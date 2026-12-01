import type { IncomingMessage, ServerResponse } from "node:http";
import type {
  ForwardTaskResponse,
  TaskRoutingEdge,
  TaskRoutingPort,
  TaskRoutingScope,
} from "../api/index.ts";
import { CollaborationMessageRequestSchema } from "../contracts/index.ts";
import { HTTP_STATUS } from "../http-status.ts";
import {
  COLLABORATION_MESSAGE_ROUTE_RE,
  getBufferedRequestBody,
  OPS_WRITE_METHODS,
  parseClientOpIdHeader,
  readFullRequestBody,
  setBufferedRequestBody,
  type OpsAdapter,
} from "./ops-adapter.ts";
import { parseCreateTaskBody } from "./tasks.ts";

export const TASK_NOT_ROUTED_CODE = "task_not_routed";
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
  | { kind: "invalid_uri" };

interface SingleTaskRouteRule {
  readonly method: string;
  readonly source: "url" | "path";
  readonly pattern: RegExp;
  readonly deferred: boolean;
  readonly checkPromptAttachments: boolean;
}

const SINGLE_TASK_ROUTE_RULES: readonly SingleTaskRouteRule[] = [
  {
    method: "GET",
    source: "url",
    pattern: /^\/api\/v1\/tasks\/([^/]+)\/status\/?$/,
    deferred: false,
    checkPromptAttachments: false,
  },
  {
    method: "GET",
    source: "path",
    pattern: /^\/api\/v1\/tasks\/([^/]+)\/snapshot\/?$/,
    deferred: false,
    checkPromptAttachments: false,
  },
  {
    method: "GET",
    source: "path",
    pattern: /^\/api\/v1\/tasks\/([^/]+)\/events$/,
    deferred: false,
    checkPromptAttachments: false,
  },
  {
    method: "GET",
    source: "url",
    pattern: /^\/api\/v1\/tasks\/([^/]+)\/permissions\/?(\?.*)?$/,
    deferred: false,
    checkPromptAttachments: false,
  },
  {
    method: "POST",
    source: "url",
    pattern: /^\/api\/v1\/tasks\/([^/]+)\/permissions\/([^/?]+)\/?$/,
    deferred: false,
    checkPromptAttachments: false,
  },
  {
    method: "POST",
    source: "url",
    pattern: /^\/api\/v1\/tasks\/([^/]+)\/prompt\/?(\?.*)?$/,
    deferred: false,
    checkPromptAttachments: true,
  },
  {
    method: "POST",
    source: "url",
    pattern: /^\/api\/v1\/tasks\/([^/]+)\/cancel\/?$/,
    deferred: false,
    checkPromptAttachments: false,
  },
  {
    method: "PUT",
    source: "url",
    pattern: /^\/api\/v1\/tasks\/([^/]+)\/config\/([^/]+)\/?$/,
    deferred: false,
    checkPromptAttachments: false,
  },
  {
    method: "PUT",
    source: "url",
    pattern: /^\/api\/v1\/tasks\/([^/]+)\/title\/?$/,
    deferred: false,
    checkPromptAttachments: false,
  },
  {
    method: "POST",
    source: "url",
    pattern: /^\/api\/v1\/tasks\/([^/]+)\/bash\/?$/,
    deferred: false,
    checkPromptAttachments: false,
  },
  {
    method: "POST",
    source: "url",
    pattern: /^\/api\/v1\/tasks\/([^/]+)\/bash\/cancel\/?$/,
    deferred: false,
    checkPromptAttachments: false,
  },
  {
    method: "POST",
    source: "url",
    pattern: /^\/api\/v1\/tasks\/([^/?]+)\/clear\/?$/,
    deferred: false,
    checkPromptAttachments: false,
  },
  {
    method: "POST",
    source: "url",
    pattern: /^\/api\/v1\/tasks\/([^/?]+)\/compact\/?$/,
    deferred: false,
    checkPromptAttachments: false,
  },
  {
    method: "POST",
    source: "url",
    pattern: /^\/api\/v1\/tasks\/([^/]+)\/archive\/?(?:\?.*)?$/,
    deferred: true,
    checkPromptAttachments: false,
  },
  {
    method: "POST",
    source: "url",
    pattern: /^\/api\/v1\/tasks\/([^/]+)\/unarchive\/?(?:\?.*)?$/,
    deferred: true,
    checkPromptAttachments: false,
  },
  {
    method: "GET",
    source: "path",
    pattern: /^\/api\/v1\/tasks\/([^/]+)\/?$/,
    deferred: false,
    checkPromptAttachments: false,
  },
  {
    method: "DELETE",
    source: "path",
    pattern: /^\/api\/v1\/tasks\/([^/]+)\/?$/,
    deferred: true,
    checkPromptAttachments: false,
  },
];

function decodeTaskId(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

function matchAddressedTaskRoute(
  method: string,
  url: string,
  path: string,
): MatchedTaskRoute | null {
  if (method === "POST" && url === "/api/v1/tasks") {
    return { kind: "create" };
  }
  const collabMatch = url.match(COLLABORATION_MESSAGE_ROUTE_RE);
  if (collabMatch && method === "POST") {
    const sourceTaskId = decodeTaskId(collabMatch[1]);
    return sourceTaskId === null
      ? { kind: "invalid_uri" }
      : { kind: "collaboration", sourceTaskId };
  }
  for (const rule of SINGLE_TASK_ROUTE_RULES) {
    if (rule.method !== method) continue;
    const candidate = rule.source === "url" ? url : path;
    const match = candidate.match(rule.pattern);
    if (!match) continue;
    const taskId = decodeTaskId(match[1]);
    if (taskId === null) return { kind: "invalid_uri" };
    return {
      kind: "single",
      taskId,
      deferred: rule.deferred,
      checkPromptAttachments: rule.checkPromptAttachments,
    };
  }
  return null;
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
  res.writeHead(result.status, { "Content-Type": result.contentType });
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

function isDeferredSingleRoute(
  route: Extract<MatchedTaskRoute, { kind: "single" }>,
  body: Buffer | undefined,
): boolean {
  return (
    route.deferred ||
    (route.checkPromptAttachments &&
      body !== undefined &&
      hasPromptAttachmentReferences(body))
  );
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
    writeTaskNotRouted(ctx.res);
    return "handled";
  }

  if (plan.kind === "local") {
    if (ctx.scope.kind === "subtree") {
      if (route.deferred) {
        writeRemoteUnsupported(ctx.res);
        return "handled";
      }
      if (route.checkPromptAttachments) {
        const bodyOutcome = await readAndBufferBody(
          ctx.req,
          ctx.res,
          ctx.onRequestBodyReadStart,
        );
        if (bodyOutcome.kind === "done") return "handled";
        if (hasPromptAttachmentReferences(bodyOutcome.bytes)) {
          writeRemoteUnsupported(ctx.res);
          return "handled";
        }
      }
    }
    return "local";
  }

  let body = preBufferedBody;
  if (body === undefined && OPS_WRITE_METHODS.has(ctx.method)) {
    const bodyOutcome = await readAndBufferBody(
      ctx.req,
      ctx.res,
      ctx.onRequestBodyReadStart,
    );
    if (bodyOutcome.kind === "done") return "handled";
    body = bodyOutcome.bytes;
  }

  if (isDeferredSingleRoute(route, body)) {
    const isDirectChild = plan.edges.some(
      (edge) => edge.remoteTaskId === route.taskId,
    );
    if (isDirectChild) {
      writeRemoteUnsupported(ctx.res);
    } else {
      writeTaskNotRouted(ctx.res);
    }
    return "handled";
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

function mergeTwoEndpointEdges(
  sourceTaskId: string,
  targetTaskId: string,
  sourceEdges: readonly TaskRoutingEdge[],
  targetEdges: readonly TaskRoutingEdge[],
): TaskRoutingEdge[] {
  const direct: TaskRoutingEdge[] = [];
  const fanout: TaskRoutingEdge[] = [];
  const seen = new Set<string>();
  const add = (edge: TaskRoutingEdge) => {
    const key = `${edge.host}\0${edge.remoteTaskId}`;
    if (seen.has(key)) return;
    seen.add(key);
    if (
      edge.remoteTaskId === sourceTaskId ||
      edge.remoteTaskId === targetTaskId
    ) {
      direct.push(edge);
    } else {
      fanout.push(edge);
    }
  };
  for (const edge of sourceEdges) add(edge);
  for (const edge of targetEdges) add(edge);
  return [...direct, ...fanout];
}

async function handleCollaborationRouting(
  ctx: RoutingContext,
  sourceTaskId: string,
): Promise<"handled" | "local"> {
  const sourcePlan = ctx.taskRouter.planRoute(sourceTaskId, ctx.scope);
  if (ctx.scope.kind === "subtree" && sourcePlan.kind === "local") {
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
    return "local";
  }

  const targetPlan = ctx.taskRouter.planRoute(targetTaskId, ctx.scope);

  if (ctx.scope.kind === "subtree") {
    if (targetPlan.kind === "local") {
      writeRemoteUnsupported(ctx.res);
      return "handled";
    }
  } else if (sourcePlan.kind === "local" && targetPlan.kind === "local") {
    return "local";
  }

  const mergedEdges = mergeTwoEndpointEdges(
    sourceTaskId,
    targetTaskId,
    sourcePlan.kind === "forward" ? sourcePlan.edges : [],
    targetPlan.kind === "forward" ? targetPlan.edges : [],
  );

  if (mergedEdges.length > 0) {
    const forwarded = await forwardEdges(ctx, mergedEdges, bodyOutcome.bytes);
    if (forwarded.kind !== "miss") {
      writeForwardTerminalOrGateway(ctx.res, forwarded);
      return "handled";
    }
  }

  if (ctx.scope.kind === "subtree") {
    writeTaskNotRouted(ctx.res);
    return "handled";
  }
  return "local";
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
    if (matched.kind === "collaboration") {
      return await handleCollaborationRouting(ctx, matched.sourceTaskId);
    }
    return await handleSingleTaskRouting(ctx, matched);
  } finally {
    req.off("aborted", onDisconnect);
    res.off("close", onClose);
  }
}
