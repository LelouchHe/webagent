import type { IncomingMessage, ServerResponse } from "node:http";
import type {
  ForwardTaskResponse,
  TaskRoutePlan,
  TaskRoutingEdge,
  TaskRoutingPort,
  TaskRoutingScope,
} from "../api/index.ts";
import { CollaborationMessageRequestSchema } from "../contracts/index.ts";
import { HTTP_STATUS } from "../http-status.ts";
import {
  getBufferedRequestBody,
  OPS_WRITE_METHODS,
  parseClientOpIdHeader,
  readFullRequestBody,
  setBufferedRequestBody,
  type OpsAdapter,
} from "./ops-adapter.ts";
import { parseCreateTaskBody } from "./tasks.ts";

export const TASK_NOT_ROUTED_CODE = "task_not_routed";
export const HOST_NOT_CONFIGURED_CODE = "host_not_configured";
export const REMOTE_UNSUPPORTED_CODE = "remote_unsupported";
export const REMOTE_UNSUPPORTED_ERROR =
  "This operation is not supported for remote tasks; run it on the instance that owns the task";

export type ParsedParentsScope =
  | { kind: "all" }
  | { kind: "subtree"; rootTaskId: string }
  | { kind: "invalid" };

export function parseParentsScopeHeader(
  req: IncomingMessage,
): ParsedParentsScope {
  const distinct = (
    req as { headersDistinct?: Record<string, string[] | undefined> }
  ).headersDistinct?.["x-webagent-parents"];
  if (distinct !== undefined) {
    if (distinct.length === 0) return { kind: "all" };
    if (distinct.length !== 1) return { kind: "invalid" };
    return validateScopeValue(distinct[0]);
  }
  const raw = req.headers["x-webagent-parents"];
  if (raw === undefined) return { kind: "all" };
  if (Array.isArray(raw)) {
    if (raw.length === 0) return { kind: "all" };
    if (raw.length !== 1) return { kind: "invalid" };
    return validateScopeValue(raw[0]);
  }
  return validateScopeValue(raw);
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function validateScopeValue(value: string): ParsedParentsScope {
  if (
    value.length === 0 ||
    value.length > 256 ||
    /\s/.test(value) ||
    value.includes(",") ||
    hasControlChar(value)
  ) {
    return { kind: "invalid" };
  }
  return { kind: "subtree", rootTaskId: value };
}

type MatchedTaskRoute =
  | {
      kind: "single";
      taskId: string;
      deferred: boolean;
      checkPromptAttachments: boolean;
    }
  | { kind: "collaboration"; sourceTaskId: string }
  | { kind: "create" }
  | { kind: "machine"; at: string | null; host: string | null }
  | { kind: "invalid_uri" };

const TASKS_PREFIX = "/api/v1/tasks/";
/**
 * Machine-level GET endpoints that accept two-stage addressing (`?at=<taskId>`
 * to locate the owning instance N, plus optional `&host=<neighbor>` to forward
 * one hop from N). Parameters are stripped before local dispatch or stage-2
 * forwarding so handlers stay unchanged.
 */
const MACHINE_ADDRESSED_PATHS = new Set([
  "/api/v1/agents",
  "/api/v1/hosts",
  "/api/v1/recent-paths",
  "/api/v1/files/info",
  "/api/v1/files/list",
]);

function stripAddressingParams(url: string): string {
  const queryStart = url.indexOf("?");
  if (queryStart === -1) return url;
  const path = url.slice(0, queryStart);
  const params = new URLSearchParams(url.slice(queryStart + 1));
  params.delete("at");
  params.delete("host");
  const rest = params.toString();
  return rest ? `${path}?${rest}` : path;
}
/**
 * Subpaths under `/api/v1/tasks/{id}/` that live outside `TaskHost` and stay
 * local to the receiving instance without task-id addressing.
 */
const NON_ROUTED_TASK_SUBPATHS = new Set(["attachments", "share", "images"]);

function decodeTaskId(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

function matchMachineRoute(
  method: string,
  url: string,
  path: string,
): Extract<MatchedTaskRoute, { kind: "machine" }> | null {
  if (method !== "GET" || !MACHINE_ADDRESSED_PATHS.has(path)) return null;
  const queryStart = url.indexOf("?");
  if (queryStart === -1) return null;
  const params = new URLSearchParams(url.slice(queryStart + 1));
  if (!params.has("at") && !params.has("host")) return null;
  return {
    kind: "machine",
    at: params.get("at"),
    host: params.get("host"),
  };
}

function matchAddressedTaskRoute(
  method: string,
  url: string,
  path: string,
): MatchedTaskRoute | null {
  if (method === "POST" && url === "/api/v1/tasks") {
    return { kind: "create" };
  }
  const machine = matchMachineRoute(method, url, path);
  if (machine) return machine;
  if (!path.startsWith(TASKS_PREFIX)) return null;
  const rest = path.slice(TASKS_PREFIX.length);
  const slashIdx = rest.indexOf("/");
  const rawId = slashIdx === -1 ? rest : rest.slice(0, slashIdx);
  if (rawId === "" || rawId === "bootstrap") return null;

  const subPath =
    slashIdx === -1 ? "" : rest.slice(slashIdx + 1).replace(/\/+$/, "");
  const firstSegment = subPath.split("/")[0] ?? "";
  if (NON_ROUTED_TASK_SUBPATHS.has(firstSegment)) return null;

  const taskId = decodeTaskId(rawId);
  if (taskId === null) return { kind: "invalid_uri" };

  if (method === "POST" && subPath === "messages") {
    return { kind: "collaboration", sourceTaskId: taskId };
  }
  const deferred =
    method === "POST" && (subPath === "archive" || subPath === "unarchive");
  const checkPromptAttachments = method === "POST" && subPath === "prompt";
  return { kind: "single", taskId, deferred, checkPromptAttachments };
}

function isResponseClosed(res: ServerResponse): boolean {
  return res.destroyed || res.writableEnded || res.socket?.destroyed === true;
}

function writeJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
): void {
  if (isResponseClosed(res)) return;
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(payload));
}

function writeTaskNotRouted(res: ServerResponse): void {
  writeJson(res, HTTP_STATUS.NOT_FOUND, {
    error: "Task not found",
    code: TASK_NOT_ROUTED_CODE,
  });
}

function writeRemoteUnsupported(res: ServerResponse): void {
  writeJson(res, HTTP_STATUS.CONFLICT, {
    error: REMOTE_UNSUPPORTED_ERROR,
    code: REMOTE_UNSUPPORTED_CODE,
  });
}

function writeForwardTerminalOrGateway(
  res: ServerResponse,
  result: Exclude<ForwardTaskResponse, { kind: "miss" }>,
): void {
  if (result.kind === "aborted") {
    if (!isResponseClosed(res)) res.end();
    return;
  }
  if (result.kind === "gateway_error") {
    writeJson(res, result.status, {
      error: result.error,
      code: result.code,
      host: result.host,
    });
    return;
  }
  if (isResponseClosed(res)) return;
  const headers: Record<string, string> = {
    "Content-Type": result.contentType,
  };
  if (result.cacheControl !== undefined) {
    headers["Cache-Control"] = result.cacheControl;
  }
  res.writeHead(result.status, headers);
  res.end(result.body);
}

async function readAndBufferBody(
  req: IncomingMessage,
  res: ServerResponse,
  onRequestBodyReadStart?: (url: string) => void,
): Promise<{ kind: "ok"; bytes: Buffer } | { kind: "done" }> {
  const existing = getBufferedRequestBody(req);
  if (existing !== undefined) {
    return { kind: "ok", bytes: existing };
  }
  onRequestBodyReadStart?.(req.url ?? "/");
  const outcome = await readFullRequestBody(req);
  if (outcome.kind === "aborted") {
    if (!isResponseClosed(res)) res.end();
    return { kind: "done" };
  }
  if (outcome.kind === "error") {
    writeJson(res, HTTP_STATUS.INTERNAL_SERVER_ERROR, {
      error: "Internal Server Error",
    });
    return { kind: "done" };
  }
  setBufferedRequestBody(req, outcome.bytes);
  return { kind: "ok", bytes: outcome.bytes };
}

function hasPromptAttachmentReferences(rawBody: Buffer): boolean {
  try {
    const parsed: unknown = JSON.parse(rawBody.toString("utf-8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return false;
    }
    const attachments = (parsed as { attachments?: unknown }).attachments;
    return Array.isArray(attachments) && attachments.length > 0;
  } catch {
    return false;
  }
}

function extractCollaborationTargetId(rawBody: Buffer): string | null {
  try {
    const parsed: unknown = JSON.parse(rawBody.toString("utf-8"));
    const validated = CollaborationMessageRequestSchema.safeParse(parsed);
    if (!validated.success || !validated.data.body.trim()) return null;
    return validated.data.targetTaskId;
  } catch {
    return null;
  }
}

function requestContentType(req: IncomingMessage): string | undefined {
  const header = req.headers["content-type"];
  return typeof header === "string" ? header : undefined;
}

interface RoutingContext {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly method: string;
  readonly url: string;
  readonly scope: TaskRoutingScope;
  readonly clientOpId: string | null;
  readonly abortController: AbortController;
  readonly taskRouter: TaskRoutingPort;
  readonly opsAdapter: OpsAdapter;
  readonly executionAvailable: boolean;
  readonly onRequestBodyReadStart?: (url: string) => void;
}

async function forwardEdges(
  ctx: RoutingContext,
  edges: readonly TaskRoutingEdge[],
  body?: Buffer,
): Promise<ForwardTaskResponse> {
  return ctx.taskRouter.forwardRequest({
    method: ctx.method,
    url: ctx.url,
    body,
    contentType: requestContentType(ctx.req),
    clientOpId: ctx.clientOpId,
    edges,
    signal: ctx.abortController.signal,
  });
}

async function isRequestDeferred(
  ctx: RoutingContext,
  route: Extract<MatchedTaskRoute, { kind: "single" }>,
  preBufferedBody: Buffer | undefined,
): Promise<
  { kind: "done" } | { kind: "ok"; deferred: boolean; body?: Buffer }
> {
  if (route.deferred) {
    return { kind: "ok", deferred: true, body: preBufferedBody };
  }
  if (!route.checkPromptAttachments) {
    return { kind: "ok", deferred: false, body: preBufferedBody };
  }
  let body = preBufferedBody;
  if (body === undefined) {
    const bodyOutcome = await readAndBufferBody(
      ctx.req,
      ctx.res,
      ctx.onRequestBodyReadStart,
    );
    if (bodyOutcome.kind === "done") return { kind: "done" };
    body = bodyOutcome.bytes;
  }
  return {
    kind: "ok",
    deferred: hasPromptAttachmentReferences(body),
    body,
  };
}

function finishDeferredMiss(ctx: RoutingContext): "handled" | "local" {
  if (ctx.scope.kind === "all") return "local";
  writeTaskNotRouted(ctx.res);
  return "handled";
}

async function handleSingleTaskRouting(
  ctx: RoutingContext,
  route: Extract<MatchedTaskRoute, { kind: "single" }>,
): Promise<"handled" | "local"> {
  let preBufferedBody: Buffer | undefined;
  if (
    ctx.scope.kind === "all" &&
    ctx.clientOpId !== null &&
    OPS_WRITE_METHODS.has(ctx.method)
  ) {
    const bodyOutcome = await readAndBufferBody(
      ctx.req,
      ctx.res,
      ctx.onRequestBodyReadStart,
    );
    if (bodyOutcome.kind === "done") return "handled";
    preBufferedBody = bodyOutcome.bytes;
    if (ctx.opsAdapter.hasCompleted(ctx.req, preBufferedBody)) {
      return "local";
    }
  }

  const plan = ctx.taskRouter.planRoute(route.taskId, ctx.scope);

  if (plan.kind === "miss") {
    const check = await isRequestDeferred(ctx, route, preBufferedBody);
    if (check.kind === "done") return "handled";
    if (check.deferred) return finishDeferredMiss(ctx);
    writeTaskNotRouted(ctx.res);
    return "handled";
  }

  if (plan.kind === "local") {
    if (ctx.scope.kind === "subtree") {
      const check = await isRequestDeferred(ctx, route, preBufferedBody);
      if (check.kind === "done") return "handled";
      if (check.deferred) {
        writeRemoteUnsupported(ctx.res);
        return "handled";
      }
    }
    return "local";
  }

  const check = await isRequestDeferred(ctx, route, preBufferedBody);
  if (check.kind === "done") return "handled";
  if (check.deferred) {
    if (isDirectEdgePlan(route.taskId, plan)) {
      writeRemoteUnsupported(ctx.res);
      return "handled";
    }
    return finishDeferredMiss(ctx);
  }

  let body = check.body;
  if (body === undefined && OPS_WRITE_METHODS.has(ctx.method)) {
    const bodyOutcome = await readAndBufferBody(
      ctx.req,
      ctx.res,
      ctx.onRequestBodyReadStart,
    );
    if (bodyOutcome.kind === "done") return "handled";
    body = bodyOutcome.bytes;
  }

  const forwarded = await forwardEdges(ctx, plan.edges, body);
  if (forwarded.kind === "miss") {
    writeTaskNotRouted(ctx.res);
    return "handled";
  }
  writeForwardTerminalOrGateway(ctx.res, forwarded);
  return "handled";
}

async function handleCreateTaskRouting(
  ctx: RoutingContext,
): Promise<"handled" | "local"> {
  if (
    !ctx.executionAvailable &&
    ctx.scope.kind === "all" &&
    !ctx.taskRouter.hasCandidateEdges(ctx.scope)
  ) {
    return "local";
  }
  const bodyOutcome = await readAndBufferBody(
    ctx.req,
    ctx.res,
    ctx.onRequestBodyReadStart,
  );
  if (bodyOutcome.kind === "done") return "handled";

  const parsed = parseCreateTaskBody(bodyOutcome.bytes.toString("utf-8"));
  if (!parsed.ok) {
    writeJson(ctx.res, HTTP_STATUS.BAD_REQUEST, parsed.payload);
    return "handled";
  }
  const { body } = parsed;

  // `host: null` explicitly suppresses addressing and creates on this service.
  if (body.host === null) {
    return "local";
  }

  // Omitted / null `parentId` targets this instance's Root.
  if (body.parentId === undefined || body.parentId === null) {
    if (
      ctx.scope.kind === "subtree" &&
      ctx.taskRouter.planRoute(ctx.taskRouter.rootTaskId(), ctx.scope).kind !==
        "local"
    ) {
      writeTaskNotRouted(ctx.res);
      return "handled";
    }
    return "local";
  }

  // Single lookup: for unscoped creates, a local tombstone resolves as "local"
  // so local create rejects it as parent_not_found rather than forwarding.
  const plan = ctx.taskRouter.planRoute(body.parentId, ctx.scope, {
    treatUnscopedTombstoneAsLocal: true,
  });
  if (plan.kind === "local") return "local";
  if (plan.kind === "miss") {
    writeTaskNotRouted(ctx.res);
    return "handled";
  }

  const forwarded = await forwardEdges(ctx, plan.edges, bodyOutcome.bytes);
  if (forwarded.kind === "miss") {
    writeTaskNotRouted(ctx.res);
    return "handled";
  }
  writeForwardTerminalOrGateway(ctx.res, forwarded);
  return "handled";
}

function isDirectEdgePlan(taskId: string, plan: TaskRoutePlan): boolean {
  return (
    plan.kind === "forward" &&
    plan.edges.some((edge) => edge.remoteTaskId === taskId)
  );
}

async function handleCollaborationRouting(
  ctx: RoutingContext,
  sourceTaskId: string,
): Promise<"handled" | "local"> {
  const sourcePlan = ctx.taskRouter.planRoute(sourceTaskId, ctx.scope);
  if (
    (ctx.scope.kind === "subtree" && sourcePlan.kind === "local") ||
    isDirectEdgePlan(sourceTaskId, sourcePlan)
  ) {
    writeRemoteUnsupported(ctx.res);
    return "handled";
  }
  if (
    ctx.scope.kind === "all" &&
    sourcePlan.kind !== "forward" &&
    !ctx.taskRouter.hasCandidateEdges(ctx.scope)
  ) {
    return "local";
  }

  const bodyOutcome = await readAndBufferBody(
    ctx.req,
    ctx.res,
    ctx.onRequestBodyReadStart,
  );
  if (bodyOutcome.kind === "done") return "handled";

  const targetTaskId = extractCollaborationTargetId(bodyOutcome.bytes);
  if (targetTaskId === null) {
    return finishDeferredMiss(ctx);
  }

  const targetPlan = ctx.taskRouter.planRoute(targetTaskId, ctx.scope);
  if (
    (ctx.scope.kind === "subtree" && targetPlan.kind === "local") ||
    isDirectEdgePlan(targetTaskId, targetPlan)
  ) {
    writeRemoteUnsupported(ctx.res);
    return "handled";
  }

  return finishDeferredMiss(ctx);
}

async function handleMachineRouting(
  ctx: RoutingContext,
  route: Extract<MatchedTaskRoute, { kind: "machine" }>,
): Promise<"handled" | "local"> {
  // Stage 1: locate owning instance N via `at=<taskId>` (omitted => local).
  if (route.at !== null) {
    const plan = ctx.taskRouter.planRoute(route.at, ctx.scope);
    if (plan.kind === "miss") {
      writeTaskNotRouted(ctx.res);
      return "handled";
    }
    if (plan.kind === "forward") {
      const forwarded = await forwardEdges(ctx, plan.edges);
      if (forwarded.kind === "miss") {
        writeTaskNotRouted(ctx.res);
        return "handled";
      }
      writeForwardTerminalOrGateway(ctx.res, forwarded);
      return "handled";
    }
  }

  // Stage 2: on N, strip `at` and `host` before local dispatch or neighbor hop.
  const strippedUrl = stripAddressingParams(ctx.url);
  if (route.host === null) {
    ctx.req.url = strippedUrl;
    return "local";
  }

  const forwarded = await ctx.taskRouter.forwardToHost({
    host: route.host,
    method: ctx.method,
    url: strippedUrl,
    signal: ctx.abortController.signal,
  });
  if (forwarded.kind === "host_not_configured") {
    writeJson(ctx.res, HTTP_STATUS.BAD_REQUEST, {
      error: `Host "${forwarded.host}" is not configured`,
      code: HOST_NOT_CONFIGURED_CODE,
    });
    return "handled";
  }
  writeForwardTerminalOrGateway(ctx.res, forwarded);
  return "handled";
}

export async function routeTaskRequest(
  req: IncomingMessage,
  res: ServerResponse,
  deps: {
    taskRouter?: TaskRoutingPort;
    opsAdapter: OpsAdapter;
    executionAvailable: boolean;
    onRequestBodyReadStart?: (url: string) => void;
  },
): Promise<"handled" | "local"> {
  const { taskRouter, opsAdapter } = deps;
  if (!taskRouter) return "local";

  const method = (req.method ?? "GET").toUpperCase();
  const url = req.url ?? "/";
  const queryStart = url.indexOf("?");
  const path = queryStart === -1 ? url : url.slice(0, queryStart);

  const matched = matchAddressedTaskRoute(method, url, path);
  if (!matched) return "local";
  if (matched.kind === "invalid_uri") {
    writeJson(res, HTTP_STATUS.BAD_REQUEST, { error: "Invalid URL encoding" });
    return "handled";
  }

  let clientOpId: string | null = null;
  if (OPS_WRITE_METHODS.has(method)) {
    const parsedOpId = parseClientOpIdHeader(req);
    if (parsedOpId.kind === "invalid") {
      writeJson(res, HTTP_STATUS.BAD_REQUEST, {
        error: "Invalid X-Client-Op-Id header",
        code: "invalid_op_id",
      });
      return "handled";
    }
    if (parsedOpId.kind === "valid") {
      clientOpId = parsedOpId.opId;
    }
  }

  const scope = parseParentsScopeHeader(req);
  if (scope.kind === "invalid") {
    writeJson(res, HTTP_STATUS.BAD_REQUEST, {
      error: "Invalid X-WebAgent-Parents header",
      code: "invalid_parents_scope",
    });
    return "handled";
  }

  const abortController = new AbortController();
  const onDisconnect = () => {
    abortController.abort();
  };
  const onClose = () => {
    if (!res.writableEnded) onDisconnect();
  };
  req.once("aborted", onDisconnect);
  res.once("close", onClose);

  try {
    const ctx: RoutingContext = {
      req,
      res,
      method,
      url,
      scope,
      clientOpId,
      abortController,
      taskRouter,
      opsAdapter,
      executionAvailable: deps.executionAvailable,
      onRequestBodyReadStart: deps.onRequestBodyReadStart,
    };
    if (matched.kind === "create") {
      return await handleCreateTaskRouting(ctx);
    }
    if (matched.kind === "machine") {
      return await handleMachineRouting(ctx, matched);
    }
    if (matched.kind === "collaboration") {
      return await handleCollaborationRouting(ctx, matched.sourceTaskId);
    }
    return await handleSingleTaskRouting(ctx, matched);
  } finally {
    req.off("aborted", onDisconnect);
    res.off("close", onClose);
  }
}
