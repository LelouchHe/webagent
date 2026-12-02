import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  CancelTaskResponseSchema as TaskCancelResponseSchema,
  ConfigOptionSchema,
  StoredEventSchema,
  WorkflowStatusSchema,
} from "../../contracts/index.ts";
import { HTTP_STATUS } from "../../http-status.ts";
import { decodeRemoteDeleteRejection } from "./delete-response.ts";
import {
  sendSyncRequest,
  type SyncFeedEntry,
  type SyncFeedTransport,
  type SyncRequestTransport,
  type SyncTimer,
} from "../../shared/sync/index.ts";
import type { HostConfig } from "../../config.ts";
import { errorMessage } from "../../types.ts";
import { resolveHostToken, TokenCommandError } from "./credentials.ts";
import type { HostUnreachableReason } from "./state.ts";
import type { RemoteTaskDeleteAttempt } from "../api.ts";
import type { RemoteTaskCreateInput } from "../tasks.ts";
import {
  TaskRemoteCancelError,
  type AgentDetailResponse,
  type AgentDirectoryResponse,
  type AgentProbeResponse,
  type TaskCancelOutcome,
  type TaskReadInput,
  type TaskReadResult,
  type TaskCreateResult,
} from "../../api/index.ts";
import {
  decodeRemoteAgentDetail,
  decodeRemoteAgentList,
  decodeRemoteAgentProbe,
  responseError,
} from "./directory.ts";
import {
  buildTaskHistoryRead,
  uniqueTaskHistorySeqs,
  type CanonicalTaskHistoryEvent,
} from "../../task-history.ts";

const REQUEST_TIMEOUT_MS = 8_000;
/** Per-attempt budget for remote task create (includes cold ACP initialize + session/new). */
export const REMOTE_CREATE_TIMEOUT_MS = 20_000;
const LIFECYCLE_REQUEST_RETRIES = 2;
export const REMOTE_STATUS_TIMEOUT_MS = 2_000;
/** Must exceed owner's DEFAULT_AGENT_PROBE_TIMEOUT_MS (30_000ms). */
export const REMOTE_PROBE_TIMEOUT_MS = 40_000;

const TaskCreateResponseSchema = z.object({
  id: z.string().min(1),
  cwd: z.string(),
  cwdDisplay: z.string(),
  parentId: z.string().nullable(),
  parentAgentId: z.string().nullable(),
  agentId: z.string().min(1),
  title: z.string().nullable(),
  model: z.string().nullable(),
  thinking: z.string().nullable(),
  workflowStatus: WorkflowStatusSchema,
  source: z.string(),
  configOptions: z.array(ConfigOptionSchema),
  agentCommands: z.object({
    epoch: z.string(),
    revision: z.number().int().nonnegative(),
    commands: z.array(
      z.object({
        name: z.string(),
        description: z.string(),
        input: z.object({ hint: z.string() }).optional(),
      }),
    ),
  }),
});

const TaskEventSchema = z.object(StoredEventSchema.shape).extend({
  id: z.number().int().optional(),
  taskId: z.string().min(1),
  seq: z.number().int().positive(),
  createdAt: z.string(),
});

const RemoteTaskStatusSchema = z.object({
  title: z.string().nullable(),
  workflowStatus: WorkflowStatusSchema,
  executionState: z.enum(["agent", "bash", "idle"]),
  lastEventAt: z.string().nullable(),
  lastAgentActivityAt: z.string().nullable(),
});

const TaskDeleteResponseSchema = z.object({
  taskId: z.string().min(1),
});

export type RemoteTaskStatus = z.infer<typeof RemoteTaskStatusSchema>;

export type HostTaskCancelRequest =
  { kind: "user" } | { kind: "agent"; reason: string; sourceLabel: string };

const FeedEntrySchema = z.object({
  pos: z.number().int().positive(),
  prev: z.number().int().nonnegative(),
  data: z.unknown(),
});

const TaskFeedEntrySchema = z.object({
  feed: z.string().min(1),
  pos: z.number().int().positive(),
  prev: z.number().int().nonnegative(),
  data: TaskEventSchema,
});

export interface OwnerTaskHistoryEvent extends CanonicalTaskHistoryEvent {
  parsedData: Record<string, unknown>;
}

export function decodeOwnerTaskEvents(
  raw: unknown,
  taskId: string,
): OwnerTaskHistoryEvent[] {
  const parsed = z.object({ events: z.array(z.unknown()) }).safeParse(raw);
  if (!parsed.success) {
    throw new HostConnectionFailure("invalid_response");
  }
  return parsed.data.events.map((event) => {
    const entry = TaskFeedEntrySchema.safeParse(event);
    if (
      !entry.success ||
      entry.data.feed !== taskId ||
      entry.data.data.taskId !== taskId ||
      entry.data.pos !== entry.data.data.seq
    ) {
      throw new HostConnectionFailure("invalid_response");
    }
    const row = entry.data.data;
    let parsedData: unknown;
    try {
      parsedData = JSON.parse(row.data) as unknown;
    } catch {
      throw new HostConnectionFailure("invalid_response");
    }
    if (
      !parsedData ||
      typeof parsedData !== "object" ||
      Array.isArray(parsedData)
    ) {
      throw new HostConnectionFailure("invalid_response");
    }
    return {
      task_id: row.taskId,
      seq: row.seq,
      type: row.type,
      created_at: row.createdAt,
      from_ref: row.fromRef,
      data: row.data,
      parsedData: parsedData as Record<string, unknown>,
    };
  });
}

export type HostTaskCreateAttempt =
  | { kind: "success"; result: TaskCreateResult }
  | { kind: "rejected"; status: number; reason: string }
  | { kind: "unknown"; reason: string }
  | { kind: "not_sent"; reason: string };

export interface HostHttpRequest {
  method: "GET" | "POST" | "DELETE";
  path: string;
  body?: unknown;
  token?: string;
  headers?: Record<string, string>;
  redirect?: RequestRedirect;
}

export interface HostConnectionOptions {
  fetch?: typeof globalThis.fetch;
  requestTransport?: SyncRequestTransport<HostHttpRequest, unknown>;
  timer?: SyncTimer;
  createRetries?: number;
  createTimeoutMs?: number;
  probeTimeoutMs?: number;
}

const DEFAULT_TIMER: SyncTimer = {
  setTimeout: (callback, ms) => {
    const handle = setTimeout(callback, ms);
    handle.unref();
    return handle;
  },
  clearTimeout: (handle) => {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
};

export class HostConnectionFailure extends Error {
  readonly reason: HostUnreachableReason;

  constructor(reason: HostUnreachableReason, options?: ErrorOptions) {
    super(reason, options);
    this.name = "HostConnectionFailure";
    this.reason = reason;
  }
}

function endpoint(baseUrl: string, path: string): string {
  return `${baseUrl.replace(/\/+$/, "")}${path}`;
}

async function responseBody(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text.trim()) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

type FencedRequestOutcome =
  | { kind: "skipped" }
  | { kind: "success"; status: number; body: unknown }
  | { kind: "rejected"; status: number; body: unknown }
  | { kind: "unknown"; reason: string; status?: number; body?: unknown };

interface HostFetchOptions {
  signal?: AbortSignal;
  token?: string;
  method?: string;
  body?: unknown;
  headers?: HeadersInit;
  redirect?: RequestRedirect;
  timeoutMs?: number | null;
}

export class HostConnection {
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly config: HostConfig;
  private readonly requestTransport: SyncRequestTransport<
    HostHttpRequest,
    unknown
  >;
  private readonly timer: SyncTimer;
  private readonly createRetries: number;
  private readonly createTimeoutMs: number;
  private readonly probeTimeoutMs: number;
  private tokenCommand: Promise<string> | null = null;

  constructor(config: HostConfig, options: HostConnectionOptions = {}) {
    this.config = config;
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.timer = options.timer ?? DEFAULT_TIMER;
    this.createRetries = Math.max(0, options.createRetries ?? 2);
    this.createTimeoutMs = options.createTimeoutMs ?? REMOTE_CREATE_TIMEOUT_MS;
    this.probeTimeoutMs = options.probeTimeoutMs ?? REMOTE_PROBE_TIMEOUT_MS;
    this.requestTransport = options.requestTransport ?? {
      send: async (opId, request, signal) => {
        const token = request.token ?? (await this.resolveToken(signal));
        const headers =
          opId !== null
            ? { ...(request.headers ?? {}), "X-Client-Op-Id": opId }
            : request.headers;
        const response = await this.fetchResponse(request.path, {
          token,
          method: request.method,
          body: request.body,
          headers,
          redirect: request.redirect,
          signal,
          timeoutMs: null,
        });
        return {
          status: response.status,
          body: await responseBody(response),
        };
      },
    };
  }

  async createTask(
    input: RemoteTaskCreateInput,
    beforeSend?: (attempt: number) => boolean | void,
  ): Promise<HostTaskCreateAttempt> {
    let token: string;
    try {
      token = await this.resolveToken();
    } catch {
      return { kind: "not_sent", reason: "Host credential is unavailable" };
    }

    const { opId, ...payload } = input;
    const outcome = await sendSyncRequest({
      opId,
      request: {
        method: "POST",
        path: "/api/v1/tasks",
        body: { ...payload, host: null },
        token,
        redirect: "error",
      },
      timeoutMs: this.createTimeoutMs,
      transport: this.requestTransport,
      timer: this.timer,
      retries: this.createRetries,
      beforeSend,
    });
    if (outcome.kind === "skipped") {
      return { kind: "not_sent", reason: "Remote task create was skipped" };
    }
    if (outcome.kind === "unknown") {
      return {
        kind: "unknown",
        reason:
          outcome.status !== undefined
            ? responseError(outcome.body, outcome.status)
            : errorMessage(outcome.error),
      };
    }
    if (outcome.kind === "rejected") {
      return {
        kind: "rejected",
        status: outcome.status,
        reason: responseError(outcome.body, outcome.status),
      };
    }
    if (outcome.status !== HTTP_STATUS.CREATED) {
      return { kind: "unknown", reason: `Unexpected HTTP ${outcome.status}` };
    }
    const parsed = TaskCreateResponseSchema.safeParse(outcome.body);
    if (!parsed.success) {
      return {
        kind: "unknown",
        reason: "Remote returned an incomplete task-create response",
      };
    }
    const activation = parsed.data;
    if (activation.parentId !== null) {
      return {
        kind: "unknown",
        reason: "Remote task-create response had unexpected parentId",
      };
    }
    return {
      kind: "success",
      result: {
        task: {
          id: activation.id,
          title: activation.title,
          agentId: activation.agentId,
          cwd: activation.cwd,
          model: activation.model,
          thinking: activation.thinking,
          parentId: activation.parentId,
          workflowStatus: activation.workflowStatus,
          source: activation.source,
        },
        session: {
          cwdDisplay: activation.cwdDisplay,
          parentAgentId: activation.parentAgentId,
          configOptions: activation.configOptions,
          agentCommands: activation.agentCommands,
        },
      },
    };
  }

  private async sendFencedIdempotentRequest(
    request: HostHttpRequest,
    beforeSend?: () => boolean | void,
  ): Promise<FencedRequestOutcome> {
    const outcome = await sendSyncRequest({
      opId: randomUUID(),
      request,
      timeoutMs: REQUEST_TIMEOUT_MS,
      transport: this.requestTransport,
      timer: this.timer,
      retries: LIFECYCLE_REQUEST_RETRIES,
      beforeSend: beforeSend ? () => beforeSend() : undefined,
    });
    if (outcome.kind === "unknown") {
      return {
        kind: "unknown",
        reason:
          outcome.status !== undefined
            ? responseError(outcome.body, outcome.status)
            : errorMessage(outcome.error),
        ...(outcome.status === undefined
          ? {}
          : { status: outcome.status, body: outcome.body }),
      };
    }
    return outcome;
  }

  async cancelTask(
    host: string,
    taskId: string,
    input: HostTaskCancelRequest,
    beforeSend?: () => void,
  ): Promise<TaskCancelOutcome["status"]> {
    let token: string;
    try {
      token = await this.resolveToken();
    } catch {
      throw new TaskRemoteCancelError(host, {
        kind: "unknown",
        reason: "Host credential is unavailable",
      });
    }
    const outcome = await this.sendFencedIdempotentRequest(
      {
        method: "POST",
        path: `/api/v1/tasks/${encodeURIComponent(taskId)}/cancel`,
        body: input,
        token,
        headers: { "X-WebAgent-Parents": taskId },
        redirect: "error",
      },
      beforeSend,
    );
    if (outcome.kind === "unknown" || outcome.kind === "skipped") {
      throw new TaskRemoteCancelError(host, {
        kind: "unknown",
        reason:
          outcome.kind === "unknown"
            ? outcome.reason
            : "Remote task cancel was skipped",
      });
    }
    if (outcome.kind === "rejected") {
      throw new TaskRemoteCancelError(host, {
        kind: "rejected",
        status: outcome.status,
        reason: responseError(outcome.body, outcome.status),
      });
    }
    const parsed = TaskCancelResponseSchema.safeParse(outcome.body);
    if (!parsed.success) {
      throw new TaskRemoteCancelError(host, {
        kind: "unknown",
        reason: "Remote returned an incomplete task-cancel response",
      });
    }
    const expectedStatus =
      parsed.data.status === "cancelling" || parsed.data.status === "superseded"
        ? HTTP_STATUS.ACCEPTED
        : HTTP_STATUS.OK;
    if (outcome.status !== expectedStatus) {
      throw new TaskRemoteCancelError(host, {
        kind: "unknown",
        reason: `Unexpected HTTP ${outcome.status} for cancel status ${parsed.data.status}`,
      });
    }
    return parsed.data.status;
  }

  async deleteTask(
    taskId: string,
    beforeSend?: () => boolean | void,
  ): Promise<RemoteTaskDeleteAttempt> {
    let token: string;
    try {
      token = await this.resolveToken();
    } catch {
      return { kind: "unknown", reason: "Host credential is unavailable" };
    }
    const outcome = await this.sendFencedIdempotentRequest(
      {
        method: "DELETE",
        path: `/api/v1/tasks/${encodeURIComponent(taskId)}`,
        token,
        headers: { "X-WebAgent-Parents": taskId },
        redirect: "error",
      },
      beforeSend,
    );
    if (outcome.kind === "skipped") {
      return { kind: "skipped" };
    }
    if (outcome.kind === "unknown") {
      if (outcome.status !== undefined) {
        const definitive = decodeRemoteDeleteRejection(
          outcome.status,
          outcome.body,
        );
        if (definitive?.kind === "deleted") return definitive;
      }
      return { kind: "unknown", reason: outcome.reason };
    }
    if (outcome.kind === "rejected") {
      const decoded = decodeRemoteDeleteRejection(outcome.status, outcome.body);
      if (decoded) return decoded;
      return {
        kind: "unknown",
        reason: `Remote returned an invalid HTTP ${outcome.status} task-delete rejection`,
      };
    }
    if (outcome.status !== HTTP_STATUS.OK) {
      return {
        kind: "unknown",
        reason: `Unexpected HTTP ${outcome.status}`,
      };
    }
    const parsed = TaskDeleteResponseSchema.safeParse(outcome.body);
    if (!parsed.success || parsed.data.taskId !== taskId) {
      return {
        kind: "unknown",
        reason: "Remote returned an invalid task-delete response",
      };
    }
    return { kind: "deleted" };
  }

  async getJson(
    path: string,
    headers?: Record<string, string>,
  ): Promise<unknown> {
    const outcome = await sendSyncRequest({
      opId: null,
      request: { method: "GET", path, headers, redirect: "error" },
      timeoutMs: REQUEST_TIMEOUT_MS,
      transport: this.requestTransport,
      timer: this.timer,
    });
    if (outcome.kind === "rejected") {
      throw new HostRequestError(path, outcome.status);
    }
    if (outcome.kind !== "success") {
      throw new HostConnectionFailure("network", {
        cause: outcome.kind === "unknown" ? outcome.error : undefined,
      });
    }
    if (outcome.body === null) {
      throw new HostConnectionFailure("invalid_response");
    }
    return outcome.body;
  }

  async readTaskStatus(
    taskId: string,
    timeoutMs = REMOTE_STATUS_TIMEOUT_MS,
  ): Promise<RemoteTaskStatus> {
    const path = `/api/v1/tasks/${encodeURIComponent(taskId)}/status`;
    const outcome = await sendSyncRequest({
      opId: null,
      request: {
        method: "GET",
        path,
        headers: { "X-WebAgent-Parents": taskId },
        redirect: "error",
      },
      timeoutMs,
      transport: this.requestTransport,
      timer: this.timer,
    });
    if (outcome.kind === "rejected") {
      throw new HostRequestError(path, outcome.status);
    }
    if (outcome.kind !== "success") {
      throw new HostConnectionFailure("network", {
        cause: outcome.kind === "unknown" ? outcome.error : undefined,
      });
    }
    const parsed = RemoteTaskStatusSchema.safeParse(outcome.body);
    if (!parsed.success) {
      throw new HostConnectionFailure("invalid_response");
    }
    return parsed.data;
  }

  async listAgents(host: string): Promise<AgentDirectoryResponse> {
    const outcome = await sendSyncRequest({
      opId: null,
      request: { method: "GET", path: "/api/v1/agents", redirect: "error" },
      timeoutMs: REQUEST_TIMEOUT_MS,
      transport: this.requestTransport,
      timer: this.timer,
    });
    return decodeRemoteAgentList(host, outcome);
  }

  async getAgent(host: string, agentId: string): Promise<AgentDetailResponse> {
    const path = `/api/v1/agents/${encodeURIComponent(agentId)}`;
    const outcome = await sendSyncRequest({
      opId: null,
      request: { method: "GET", path, redirect: "error" },
      timeoutMs: REQUEST_TIMEOUT_MS,
      transport: this.requestTransport,
      timer: this.timer,
    });
    return decodeRemoteAgentDetail(host, agentId, outcome);
  }

  async probeAgent(host: string, agentId: string): Promise<AgentProbeResponse> {
    const path = `/api/v1/agents/${encodeURIComponent(agentId)}/probe`;
    const outcome = await sendSyncRequest({
      opId: null,
      request: { method: "POST", path, redirect: "error" },
      timeoutMs: this.probeTimeoutMs,
      transport: this.requestTransport,
      timer: this.timer,
    });
    return decodeRemoteAgentProbe(host, agentId, outcome);
  }

  async readTaskEvents(taskId: string): Promise<OwnerTaskHistoryEvent[]> {
    const raw = await this.getJson(
      `/api/v1/tasks/${encodeURIComponent(taskId)}/events`,
      { "X-WebAgent-Parents": taskId },
    );
    return decodeOwnerTaskEvents(raw, taskId);
  }

  async readTaskHistory(
    taskId: string,
    input: TaskReadInput,
  ): Promise<TaskReadResult> {
    uniqueTaskHistorySeqs(input.seqs);
    return buildTaskHistoryRead({
      taskId,
      events: await this.readTaskEvents(taskId),
      seqs: input.seqs,
    });
  }

  forwardContext() {
    return {
      baseUrl: this.config.url,
      fetchImpl: this.fetchImpl,
      resolveToken: (signal?: AbortSignal) => this.resolveToken(signal),
    };
  }

  feedTransport(): SyncFeedTransport<unknown> {
    return {
      read: (after, signal) => this.readLinkOutbox(after, signal),
      watch: (input) => this.watchLinkOutbox(input),
    };
  }

  pushTransport(): SyncRequestTransport<unknown, unknown> {
    return {
      send: async (opId, request, signal) => {
        const token = await this.resolveToken(signal);
        const response = await this.fetchResponse("/api/v1/link/entries", {
          token,
          method: "POST",
          body: request,
          headers: opId !== null ? { "X-Client-Op-Id": opId } : undefined,
          signal,
          timeoutMs: null,
          redirect: "error",
        });
        return {
          status: response.status,
          body: await responseBody(response),
        };
      },
    };
  }

  static failureReason(error: unknown): HostUnreachableReason {
    if (error instanceof TokenCommandError) return "token_command_failed";
    if (error instanceof HostConnectionFailure) return error.reason;
    return "network";
  }

  private async readLinkOutbox(
    after: number,
    signal: AbortSignal,
  ): Promise<SyncFeedEntry<unknown>[]> {
    const token = await this.resolveToken(signal);
    const response = await this.fetchResponse(
      `/api/v1/link/outbox?after=${encodeURIComponent(String(after))}&limit=100`,
      { token, signal, redirect: "error" },
    );
    if (!response.ok) throw this.httpFailure(response.status);
    let raw: unknown;
    try {
      raw = (await response.json()) as unknown;
    } catch {
      throw new HostConnectionFailure("invalid_response");
    }
    const parsed = z
      .object({ entries: z.array(FeedEntrySchema) })
      .safeParse(raw);
    if (!parsed.success) {
      throw new HostConnectionFailure("invalid_response");
    }
    return parsed.data.entries;
  }

  private async watchLinkOutbox(input: {
    after: number;
    signal: AbortSignal;
    connected(): void;
    activity(): void;
    entry(entry: SyncFeedEntry<unknown>): void | Promise<void>;
  }): Promise<void> {
    const token = await this.resolveToken(input.signal);
    if (input.signal.aborted) return;
    let response: Response;
    try {
      response = await this.fetchResponse(
        `/api/v1/link/watch?after=${encodeURIComponent(String(input.after))}`,
        { token, signal: input.signal, timeoutMs: null, redirect: "error" },
      );
    } catch (error) {
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- signal can abort across await
      if (input.signal.aborted) throw error;
      throw new HostConnectionFailure("network", { cause: error });
    }
    if (!response.ok) throw this.httpFailure(response.status);
    if (!response.body) throw new HostConnectionFailure("invalid_response");
    await this.consumeWatch(response.body, input);
  }

  private async resolveToken(signal?: AbortSignal): Promise<string> {
    while (this.tokenCommand) {
      try {
        await this.tokenCommand;
      } catch {
        // The prior attempt reports its own outcome.
      }
      if (signal?.aborted) {
        throw new Error("stale host attempt");
      }
    }
    if (signal?.aborted) {
      throw new Error("stale host attempt");
    }
    const command = resolveHostToken(this.config.token, undefined, signal);
    this.tokenCommand = command;
    try {
      return await command;
    } finally {
      if (this.tokenCommand === command) this.tokenCommand = null;
    }
  }

  private fetchResponse(
    path: string,
    options: HostFetchOptions = {},
  ): Promise<Response> {
    const headers = new Headers(options.headers);
    if (options.token) {
      headers.set("Authorization", `Bearer ${options.token}`);
    }
    const body =
      options.body === undefined ? undefined : JSON.stringify(options.body);
    if (body !== undefined && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }
    const timeoutSignal =
      options.timeoutMs === null
        ? null
        : AbortSignal.timeout(options.timeoutMs ?? REQUEST_TIMEOUT_MS);
    const signal =
      options.signal && timeoutSignal
        ? AbortSignal.any([options.signal, timeoutSignal])
        : (options.signal ?? timeoutSignal ?? undefined);
    return this.fetchImpl(endpoint(this.config.url, path), {
      method: options.method ?? "GET",
      headers,
      body,
      ...(options.redirect ? { redirect: options.redirect } : {}),
      signal,
    });
  }

  private httpFailure(status: number): HostConnectionFailure {
    return new HostConnectionFailure(
      status === HTTP_STATUS.UNAUTHORIZED || status === HTTP_STATUS.FORBIDDEN
        ? "unauthorized"
        : "network",
    );
  }

  private async consumeWatch(
    body: ReadableStream<Uint8Array>,
    input: {
      signal: AbortSignal;
      connected(): void;
      activity(): void;
      entry(entry: SyncFeedEntry<unknown>): void | Promise<void>;
    },
  ): Promise<void> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let connected = false;
    try {
      while (!input.signal.aborted) {
        const result = await reader.read();
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- signal can abort across await
        if (input.signal.aborted) return;
        if (result.done) throw new HostConnectionFailure("network");
        buffer += decoder.decode(result.value, { stream: true });
        let boundary = buffer.indexOf("\n\n");
        while (boundary >= 0) {
          const frame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          const lines = frame.split(/\r?\n/);
          const event = lines
            .find((line) => line.startsWith("event:"))
            ?.slice(6)
            .trim();
          const data = lines
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trimStart())
            .join("\n");
          if (event === "connected") {
            connected = true;
            input.connected();
          } else if (connected && event === "heartbeat") {
            input.activity();
          } else if (connected && event === "entry" && data) {
            let parsedJson: unknown;
            try {
              parsedJson = JSON.parse(data) as unknown;
            } catch {
              throw new HostConnectionFailure("invalid_response");
            }
            const parsed = FeedEntrySchema.safeParse(parsedJson);
            if (!parsed.success)
              throw new HostConnectionFailure("invalid_response");
            await input.entry(parsed.data);
          }
          boundary = buffer.indexOf("\n\n");
        }
      }
    } finally {
      reader.releaseLock();
    }
  }
}

export class HostRequestError extends Error {
  readonly path: string;
  readonly status: number;

  constructor(path: string, status: number) {
    super(`Remote request failed with HTTP ${status}`);
    this.name = "HostRequestError";
    this.path = path;
    this.status = status;
  }
}
