import type { HostConfig } from "../../config.ts";
import type { RemoteTaskDeleteAttempt } from "../api.ts";
import type {
  RemoteTaskCreateInput,
  RemoteTaskCreateTransport,
} from "../tasks.ts";
import type {
  AgentDetailResponse,
  AgentDirectoryResponse,
  AgentProbeResponse,
  HostStatusEntry,
  TaskListItem,
  TaskCreateResult,
  TaskQueryInput,
  TaskQueryResult,
  TaskReadInput,
  TaskReadResult,
} from "../../api/index.ts";
import { isoFromMillis } from "../../shared/time.ts";
import { buildTaskHistoryQuery } from "../../task-history.ts";
import {
  DirectoryError,
  TaskHostNotConfiguredError,
  TaskRemoteCreateNotSentError,
  TaskRemoteCreateRejectedError,
  TaskRemoteCreateUnknownError,
} from "../../api/index.ts";
import { log } from "../../log.ts";
import {
  HostConnection,
  HostConnectionFailure,
  REMOTE_STATUS_TIMEOUT_MS,
  type HostTaskCancelRequest,
} from "./connection.ts";
import { openRemoteTaskEventStream } from "./sse-relay.ts";
import {
  executeForwardHttpAttempt,
  FORWARD_REQUEST_TIMEOUT_MS,
  type ForwardHttpAttemptInput,
  type ForwardHttpAttemptResult,
} from "./forward.ts";
import type {
  HostRuntimeState,
  HostConnectionState,
  HostUnreachableReason,
} from "./state.ts";

const hlog = log.scope("hosts");

export interface RemoteTask {
  localTaskId: string;
  remoteTaskId: string;
  host: string;
}

export interface HostLinkWorker {
  start(): void;
  stop(): void;
  wakeOutbox(): void;
}

export interface HostRegistryOptions {
  fetch?: typeof globalThis.fetch;
  statusTimeoutMs?: number;
  forwardTimeoutMs?: number;
  listLinks: () => RemoteTask[];
  createLinkWorker?: (input: {
    host: string;
    connection: HostConnection;
    onState: (
      state: HostConnectionState,
      reason?: HostUnreachableReason,
    ) => void;
  }) => HostLinkWorker;
}

export class HostRegistry implements RemoteTaskCreateTransport {
  private readonly states = new Map<string, HostRuntimeState>();
  private readonly connections = new Map<string, HostConnection>();
  private readonly workers = new Map<string, HostLinkWorker>();
  private readonly statusTimeoutMs: number;
  private readonly forwardTimeoutMs: number;
  private started = false;
  private readonly options?: HostRegistryOptions;

  constructor(
    configs: Record<string, HostConfig>,
    options?: HostRegistryOptions,
  ) {
    this.options = options;
    this.statusTimeoutMs = options?.statusTimeoutMs ?? REMOTE_STATUS_TIMEOUT_MS;
    this.forwardTimeoutMs =
      options?.forwardTimeoutMs ?? FORWARD_REQUEST_TIMEOUT_MS;
    for (const [name, config] of Object.entries(configs)) {
      this.states.set(name, {
        name,
        url: config.url,
        state: "connecting",
        reason: null,
        since: Date.now(),
      });
      const connection = new HostConnection(config, {
        fetch: options?.fetch,
      });
      this.connections.set(name, connection);
      if (options?.createLinkWorker) {
        this.workers.set(
          name,
          options.createLinkWorker({
            host: name,
            connection,
            onState: (state, reason) => {
              this.transition(name, state, reason);
            },
          }),
        );
      }
    }
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    for (const worker of this.workers.values()) worker.start();
  }

  stopAll(): void {
    for (const worker of this.workers.values()) worker.stop();
  }

  wakeOutbox(host: string): void {
    this.workers.get(host)?.wakeOutbox();
  }

  list(): HostRuntimeState[] {
    return [...this.states.values()].map((state) => ({ ...state }));
  }

  listHostStatus(): HostStatusEntry[] {
    return [...this.states.values()].map((state) => ({
      name: state.name,
      url: state.url,
      state: state.state,
      ...(state.reason ? { reason: state.reason } : {}),
      since: isoFromMillis(state.since),
    }));
  }

  private requireConnection(host: string): HostConnection {
    const connection = this.connections.get(host);
    if (!connection) {
      throw new DirectoryError(
        "host_not_configured",
        `Host ${host} is not configured`,
      );
    }
    return connection;
  }

  async listAgents(host: string): Promise<AgentDirectoryResponse> {
    return this.requireConnection(host).listAgents(host);
  }

  async getAgent(host: string, agentId: string): Promise<AgentDetailResponse> {
    return this.requireConnection(host).getAgent(host, agentId);
  }

  async probeAgent(host: string, agentId: string): Promise<AgentProbeResponse> {
    return this.requireConnection(host).probeAgent(host, agentId);
  }

  async create(
    host: string,
    input: RemoteTaskCreateInput,
    beforeSend?: (attempt: number) => boolean | void,
  ): Promise<TaskCreateResult> {
    const connection = this.connections.get(host);
    if (!connection) throw new TaskHostNotConfiguredError(host);
    const attempt = await connection.createTask(input, beforeSend);
    switch (attempt.kind) {
      case "success":
        return attempt.result;
      case "rejected":
        throw new TaskRemoteCreateRejectedError(
          host,
          attempt.status,
          attempt.reason,
        );
      case "unknown":
        throw new TaskRemoteCreateUnknownError(host, attempt.reason);
      case "not_sent":
        throw new TaskRemoteCreateNotSentError(host, attempt.reason);
    }
  }

  async listRemoteChildren(localParentTaskId: string): Promise<TaskListItem[]> {
    const links = this.linksForParent(localParentTaskId);
    return Promise.all(links.map((link) => this.readChildStatusItem(link)));
  }

  async forwardHttpRequest(
    host: string,
    input: ForwardHttpAttemptInput,
  ): Promise<ForwardHttpAttemptResult> {
    const connection = this.connections.get(host);
    if (!connection) {
      return {
        kind: "network",
        reason: `Host "${host}" is not configured`,
      };
    }
    return executeForwardHttpAttempt(
      {
        ...connection.forwardContext(),
        defaultTimeoutMs: this.forwardTimeoutMs,
      },
      input,
    );
  }

  async openTaskEventStream(
    host: string,
    remoteTaskId: string,
    signal: AbortSignal,
  ): Promise<ReadableStream<Uint8Array>> {
    const connection = this.connections.get(host);
    if (!connection) {
      throw new HostConnectionFailure("network");
    }
    return openRemoteTaskEventStream(
      connection.forwardContext(),
      remoteTaskId,
      signal,
    );
  }

  hasConnections(): boolean {
    return this.connections.size > 0;
  }

  hasHost(host: string): boolean {
    return this.connections.has(host);
  }

  hasRemoteChild(localParentTaskId: string): boolean {
    if (this.connections.size === 0) return false;
    return this.linksForParent(localParentTaskId).length > 0;
  }

  private resolveLink(
    predicate: (candidate: RemoteTask) => boolean,
  ): RemoteTaskTarget | undefined {
    if (this.connections.size === 0) return undefined;
    const link = (this.options?.listLinks() ?? []).find(predicate);
    if (!link) return undefined;
    const connection = this.connections.get(link.host);
    if (!connection) return undefined;
    return {
      host: link.host,
      taskId: link.remoteTaskId,
      parentTaskId: link.localTaskId,
      connection,
    };
  }

  resolveRemoteChild(
    localParentTaskId: string,
    remoteTaskId: string,
  ): RemoteTaskTarget | undefined {
    return this.resolveLink(
      (candidate) =>
        candidate.localTaskId === localParentTaskId &&
        candidate.remoteTaskId === remoteTaskId,
    );
  }

  resolveRemoteChildByTaskId(
    remoteTaskId: string,
    isLiveParent: (localTaskId: string) => boolean,
  ): RemoteTaskTarget | undefined {
    return this.resolveLink(
      (candidate) =>
        candidate.remoteTaskId === remoteTaskId &&
        isLiveParent(candidate.localTaskId),
    );
  }

  cancelRemote(
    target: RemoteTaskTarget,
    input: HostTaskCancelRequest,
    beforeSend?: () => void,
  ): Promise<"idle" | "cancelling" | "cancelled" | "superseded"> {
    return target.connection.cancelTask(
      target.host,
      target.taskId,
      input,
      beforeSend,
    );
  }

  async deleteRemote(
    host: string,
    taskId: string,
    beforeSend?: () => boolean | void,
  ): Promise<RemoteTaskDeleteAttempt> {
    const connection = this.connections.get(host);
    if (!connection) {
      return { kind: "unknown", reason: `Host "${host}" is not configured` };
    }
    return connection.deleteTask(taskId, beforeSend);
  }

  async queryRemote(
    target: RemoteTaskTarget,
    input: TaskQueryInput,
  ): Promise<TaskQueryResult> {
    const events = await target.connection.readTaskEvents(target.taskId);
    const maxSeq = events.reduce((max, event) => Math.max(max, event.seq), 0);
    return buildTaskHistoryQuery({
      taskId: target.taskId,
      events,
      maxSeq,
      range: input.range,
      text: input.text,
    });
  }

  async readRemote(
    target: RemoteTaskTarget,
    input: TaskReadInput,
  ): Promise<TaskReadResult> {
    return target.connection.readTaskHistory(target.taskId, input);
  }

  private async readChildStatusItem(link: RemoteTask): Promise<TaskListItem> {
    const connection = this.connections.get(link.host);
    const watchConnected = this.states.get(link.host)?.state === "connected";
    if (!connection) {
      return {
        id: link.remoteTaskId,
        relation: "child",
        host: link.host,
        unreachable: true,
      };
    }
    try {
      const status = await connection.readTaskStatus(
        link.remoteTaskId,
        this.statusTimeoutMs,
      );
      return {
        id: link.remoteTaskId,
        relation: "child",
        host: link.host,
        title: status.title,
        workflowStatus: status.workflowStatus,
        executionState: status.executionState,
        lastEventAt: status.lastEventAt,
        lastAgentActivityAt: status.lastAgentActivityAt,
        ...(watchConnected ? {} : { unreachable: true as const }),
      };
    } catch {
      return {
        id: link.remoteTaskId,
        relation: "child",
        host: link.host,
        unreachable: true,
      };
    }
  }

  private linksForParent(localTaskId: string): RemoteTask[] {
    return (this.options?.listLinks() ?? []).filter(
      (link) => link.localTaskId === localTaskId,
    );
  }

  private transition(
    name: string,
    state: HostConnectionState,
    reason?: HostUnreachableReason,
  ): void {
    const current = this.states.get(name);
    if (!current) return;
    const nextReason = state === "unreachable" ? (reason ?? "network") : null;
    if (current.state === state && current.reason === nextReason) return;
    this.states.set(name, {
      ...current,
      state,
      reason: nextReason,
      since: Date.now(),
    });
    hlog.info("state changed", {
      host: name,
      state,
      ...(nextReason ? { reason: nextReason } : {}),
    });
  }
}

export interface RemoteTaskTarget {
  host: string;
  taskId: string;
  parentTaskId: string;
  connection: HostConnection;
}
