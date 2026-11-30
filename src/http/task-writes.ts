import {
  BashRequestSchema,
  ClearRequestSchema,
  CompactRequestSchema,
  PromptRequestSchema,
  SetConfigRequestSchema,
  SetTitleRequestSchema,
} from "../contracts/index.ts";
import { HTTP_STATUS } from "../http-status.ts";
import { getValidatedClientOpId, isOpsClaimedRequest } from "./ops-adapter.ts";
import {
  json,
  parseJsonBody,
  principalByRequest,
  toUserCaller,
  type RouteContext,
  type RouteDispatchResult,
} from "./shared.ts";

const FORBIDDEN_ATTACHMENT_KEYS = new Set([
  "uri",
  "data",
  "path",
  "width",
  "height",
]);

function formatPromptBodyError(
  issues: ReadonlyArray<{
    code: string;
    keys?: unknown[];
    path: PropertyKey[];
  }>,
): string {
  for (const issue of issues) {
    if (
      issue.code === "unrecognized_keys" &&
      issue.path[0] === "attachments" &&
      Array.isArray(issue.keys) &&
      issue.keys.some(
        (k) => typeof k === "string" && FORBIDDEN_ATTACHMENT_KEYS.has(k),
      )
    ) {
      return "Client must not supply uri/data/path/width/height";
    }
  }
  return "Invalid prompt request body";
}

async function handlePrompt(
  ctx: RouteContext,
  rawTaskId: string,
): Promise<void> {
  const { req, res, deps, readBody } = ctx;
  const caller = toUserCaller(principalByRequest.get(req));
  if (!caller) {
    json(res, HTTP_STATUS.FORBIDDEN, { error: "Forbidden" });
    return;
  }
  const taskId = decodeURIComponent(rawTaskId);
  const opId = getValidatedClientOpId(req);
  const requestState = { aborted: false };
  const cancellation = isOpsClaimedRequest(req)
    ? undefined
    : {
        onReserved: (release: () => void) => {
          const abortPromptSubmission = () => {
            requestState.aborted = true;
            release();
          };
          res.once("finish", release);
          req.once("aborted", abortPromptSubmission);
          res.once("close", () => {
            if (!res.writableEnded) abortPromptSubmission();
          });
        },
        isAborted: () => requestState.aborted,
      };

  await deps.taskOps.submitPrompt(caller, {
    taskId,
    opId,
    cancellation,
    readInput: async () => {
      let rawParsed: unknown;
      try {
        const raw = await readBody(req);
        rawParsed = JSON.parse(raw) as unknown;
      } catch {
        return requestState.aborted
          ? { kind: "aborted" }
          : { kind: "invalid_json" };
      }
      const validated = PromptRequestSchema.safeParse(rawParsed);
      if (!validated.success) {
        return {
          kind: "invalid_input",
          message: formatPromptBodyError(validated.error.issues),
        };
      }
      return { kind: "ok", body: validated.data };
    },
    respond: (result) => {
      switch (result.kind) {
        case "accepted":
          json(res, HTTP_STATUS.ACCEPTED, { status: "accepted" });
          return;
        case "aborted":
          return;
        case "not_found":
          json(res, HTTP_STATUS.NOT_FOUND, { error: "Task not found" });
          return;
        case "manager_unavailable":
          json(res, HTTP_STATUS.SERVICE_UNAVAILABLE, {
            error: "Task manager not available",
          });
          return;
        case "agent_unavailable":
          json(res, HTTP_STATUS.SERVICE_UNAVAILABLE, {
            error: result.message,
          });
          return;
        case "busy":
          json(res, HTTP_STATUS.CONFLICT, {
            error: "Task is busy",
            busyKind: result.busyKind,
          });
          return;
        case "resume_failed":
          json(res, HTTP_STATUS.INTERNAL_SERVER_ERROR, {
            error: result.message,
          });
          return;
        case "cancelled_before_start":
          json(res, HTTP_STATUS.CONFLICT, {
            error: "Prompt was cancelled before start",
          });
          return;
        case "invalid_input":
          json(res, HTTP_STATUS.BAD_REQUEST, { error: result.message });
          return;
        case "unknown_command":
          json(res, HTTP_STATUS.UNPROCESSABLE_CONTENT, {
            error: "Unknown command",
            command: result.command,
            prefix: result.prefix,
          });
          return;
      }
    },
  });
}

async function handleBash(ctx: RouteContext, rawTaskId: string): Promise<void> {
  const { req, res, deps, readBody } = ctx;
  const caller = toUserCaller(principalByRequest.get(req));
  if (!caller) {
    json(res, HTTP_STATUS.FORBIDDEN, { error: "Forbidden" });
    return;
  }
  const taskId = decodeURIComponent(rawTaskId);
  const result = await deps.taskOps.startBash(caller, taskId, async () => {
    const parsed = await parseJsonBody<unknown>(req, readBody);
    if (!parsed.ok) return { kind: "invalid_json" };
    const validated = BashRequestSchema.safeParse(parsed.body);
    if (!validated.success) {
      return { kind: "invalid_input", message: "Invalid bash request body" };
    }
    return { kind: "ok", command: validated.data.command };
  });
  switch (result.kind) {
    case "accepted":
      json(res, HTTP_STATUS.ACCEPTED, { status: "accepted" });
      return;
    case "not_found":
      json(res, HTTP_STATUS.NOT_FOUND, { error: "Task not found" });
      return;
    case "manager_unavailable":
      json(res, HTTP_STATUS.SERVICE_UNAVAILABLE, {
        error: "Task manager not available",
      });
      return;
    case "already_running":
      json(res, HTTP_STATUS.CONFLICT, {
        error: "A bash command is already running in this task",
      });
      return;
    case "invalid_input":
      json(res, HTTP_STATUS.BAD_REQUEST, { error: result.message });
      return;
  }
}

async function handleSetConfig(
  ctx: RouteContext,
  rawTaskId: string,
  rawConfigId: string,
): Promise<void> {
  const { req, res, deps, readBody } = ctx;
  const caller = toUserCaller(principalByRequest.get(req));
  if (!caller) {
    json(res, HTTP_STATUS.FORBIDDEN, { error: "Forbidden" });
    return;
  }
  const taskId = decodeURIComponent(rawTaskId);
  const configId = decodeURIComponent(rawConfigId).replace(/-/g, "_");
  const result = await deps.taskOps.setConfig(
    caller,
    taskId,
    configId,
    async () => {
      const parsed = await parseJsonBody<unknown>(req, readBody);
      if (!parsed.ok) return { kind: "invalid_json" };
      const validated = SetConfigRequestSchema.safeParse(parsed.body);
      if (!validated.success) {
        return {
          kind: "invalid_input",
          message: "Invalid config request body",
        };
      }
      return { kind: "ok", value: validated.data.value };
    },
  );
  switch (result.kind) {
    case "ok":
      json(res, HTTP_STATUS.OK, {
        configOptions: result.configOptions,
      });
      return;
    case "not_found":
      json(res, HTTP_STATUS.NOT_FOUND, { error: "Task not found" });
      return;
    case "manager_unavailable":
      json(res, HTTP_STATUS.SERVICE_UNAVAILABLE, {
        error: "Task manager not available",
      });
      return;
    case "agent_unavailable":
      json(res, HTTP_STATUS.SERVICE_UNAVAILABLE, {
        error: result.message,
      });
      return;
    case "invalid_input":
      json(res, HTTP_STATUS.BAD_REQUEST, { error: result.message });
      return;
    case "execution_replaced":
      json(res, HTTP_STATUS.CONFLICT, {
        error: "Task execution was replaced; retry the request",
      });
      return;
    case "resume_failed":
    case "failed":
      json(res, HTTP_STATUS.INTERNAL_SERVER_ERROR, {
        error: result.message,
      });
      return;
  }
}

async function handleSetTitle(
  ctx: RouteContext,
  rawTaskId: string,
): Promise<void> {
  const { req, res, deps, readBody } = ctx;
  const caller = toUserCaller(principalByRequest.get(req));
  if (!caller) {
    json(res, HTTP_STATUS.FORBIDDEN, { error: "Forbidden" });
    return;
  }
  const taskId = decodeURIComponent(rawTaskId);
  const result = await deps.taskOps.setTitle(caller, taskId, async () => {
    const parsed = await parseJsonBody<unknown>(req, readBody);
    if (!parsed.ok) return { kind: "invalid_json" };
    const validated = SetTitleRequestSchema.safeParse(parsed.body);
    if (!validated.success) {
      return { kind: "invalid_input", message: "Invalid title request body" };
    }
    return { kind: "ok", value: validated.data.value };
  });
  switch (result.kind) {
    case "ok":
      json(res, HTTP_STATUS.OK, { title: result.title });
      return;
    case "not_found":
      json(res, HTTP_STATUS.NOT_FOUND, { error: "Task not found" });
      return;
    case "invalid_input":
      json(res, HTTP_STATUS.BAD_REQUEST, { error: result.message });
      return;
  }
}

async function handleCompact(
  ctx: RouteContext,
  rawTaskId: string,
): Promise<void> {
  const { req, res, deps, readBody } = ctx;
  const caller = toUserCaller(principalByRequest.get(req));
  if (!caller) {
    json(res, HTTP_STATUS.FORBIDDEN, { error: "Forbidden" });
    return;
  }
  const taskId = decodeURIComponent(rawTaskId);
  const result = await deps.taskOps.compact(
    caller,
    taskId,
    async () => {
      let rawParsed: unknown;
      try {
        rawParsed = JSON.parse(await readBody(req)) as unknown;
      } catch {
        return { kind: "invalid_json" };
      }
      const validated = CompactRequestSchema.safeParse(rawParsed);
      if (!validated.success) {
        return {
          kind: "invalid_input",
          message: "Compact prompt must be a string",
        };
      }
      return { kind: "ok", prompt: validated.data.prompt };
    },
    () => {
      json(res, HTTP_STATUS.ACCEPTED, { status: "accepted" });
    },
  );
  switch (result.kind) {
    case "accepted":
      return;
    case "not_found":
      json(res, HTTP_STATUS.NOT_FOUND, { error: "Task not found" });
      return;
    case "invalid_input":
      json(res, HTTP_STATUS.BAD_REQUEST, { error: result.message });
      return;
    case "manager_unavailable":
      json(res, HTTP_STATUS.SERVICE_UNAVAILABLE, {
        error: "Task manager not available",
      });
      return;
    case "agent_unavailable":
      json(res, HTTP_STATUS.SERVICE_UNAVAILABLE, {
        error: result.message,
      });
      return;
    case "agent_not_ready":
      json(res, HTTP_STATUS.SERVICE_UNAVAILABLE, {
        error: "Agent not ready yet",
      });
      return;
    case "resume_failed":
      json(res, HTTP_STATUS.INTERNAL_SERVER_ERROR, {
        error: result.message,
      });
      return;
    case "busy":
      json(res, HTTP_STATUS.CONFLICT, {
        error: result.message,
        ...(result.busyKind !== undefined ? { busyKind: result.busyKind } : {}),
      });
      return;
    case "already_pending":
      json(res, HTTP_STATUS.CONFLICT, {
        error: "Task already has a pending compact summary",
      });
      return;
    case "session_unavailable":
      json(res, HTTP_STATUS.SERVICE_UNAVAILABLE, {
        error: "Task is not available for the current agent",
      });
      return;
  }
}

async function handleClear(
  ctx: RouteContext,
  rawTaskId: string,
): Promise<void> {
  const { req, res, deps, readBody } = ctx;
  const caller = toUserCaller(principalByRequest.get(req));
  if (!caller) {
    json(res, HTTP_STATUS.FORBIDDEN, { error: "Forbidden" });
    return;
  }
  const taskId = decodeURIComponent(rawTaskId);
  const result = await deps.taskOps.clear(caller, taskId, async () => {
    let raw: string;
    try {
      raw = await readBody(req);
    } catch {
      return { kind: "invalid_json" };
    }
    if (!raw) return { kind: "ok" };
    let rawParsed: unknown;
    try {
      rawParsed = JSON.parse(raw) as unknown;
    } catch {
      return { kind: "invalid_json" };
    }
    const validated = ClearRequestSchema.safeParse(rawParsed);
    if (!validated.success) {
      const firstPath = validated.error.issues[0]?.path[0];
      return {
        kind: "invalid_input",
        message:
          firstPath === "agentId"
            ? "agentId must be a string"
            : "Invalid clear request body",
      };
    }
    return {
      kind: "ok",
      cwd: validated.data.cwd,
      agentId: validated.data.agentId,
    };
  });
  switch (result.kind) {
    case "ok":
      json(res, HTTP_STATUS.OK, result.data);
      return;
    case "not_found":
      json(res, HTTP_STATUS.NOT_FOUND, {
        error: result.message ?? "Task not found",
      });
      return;
    case "manager_unavailable":
      json(res, HTTP_STATUS.SERVICE_UNAVAILABLE, {
        error: "Task manager not available",
      });
      return;
    case "busy":
      json(res, HTTP_STATUS.CONFLICT, { error: result.message });
      return;
    case "invalid_input":
      json(res, HTTP_STATUS.BAD_REQUEST, { error: result.message });
      return;
    case "agent_unavailable":
      json(res, HTTP_STATUS.SERVICE_UNAVAILABLE, {
        error: result.message,
        agentId: result.agentId,
      });
      return;
  }
}

export function handleTaskWriteRoutes(ctx: RouteContext): RouteDispatchResult {
  const { req, res, url, deps } = ctx;

  // POST /api/v1/tasks/:id/prompt
  const promptMatch = url.match(
    /^\/api\/v1\/tasks\/([^/]+)\/prompt\/?(\?.*)?$/,
  );
  if (promptMatch && req.method === "POST") {
    return handlePrompt(ctx, promptMatch[1]);
  }

  // POST /api/v1/tasks/:id/bash
  const bashMatch = url.match(/^\/api\/v1\/tasks\/([^/]+)\/bash\/?$/);
  if (bashMatch && req.method === "POST") {
    return handleBash(ctx, bashMatch[1]);
  }

  // POST /api/v1/tasks/:id/bash/cancel
  const bashCancelMatch = url.match(
    /^\/api\/v1\/tasks\/([^/]+)\/bash\/cancel\/?$/,
  );
  if (bashCancelMatch && req.method === "POST") {
    const caller = toUserCaller(principalByRequest.get(req));
    if (!caller) {
      json(res, HTTP_STATUS.FORBIDDEN, { error: "Forbidden" });
      return true;
    }
    const taskId = decodeURIComponent(bashCancelMatch[1]);
    const result = deps.taskOps.cancelBash(caller, taskId);
    if (result.kind === "not_found") {
      json(res, HTTP_STATUS.NOT_FOUND, { error: "Task not found" });
      return true;
    }
    json(res, HTTP_STATUS.OK, { ok: true });
    return true;
  }

  // PUT /api/v1/tasks/:id/config/:configId
  const configPutMatch = url.match(
    /^\/api\/v1\/tasks\/([^/]+)\/config\/([^/]+)\/?$/,
  );
  if (configPutMatch && req.method === "PUT") {
    return handleSetConfig(ctx, configPutMatch[1], configPutMatch[2]);
  }

  // PUT /api/v1/tasks/:id/title
  const titlePutMatch = url.match(/^\/api\/v1\/tasks\/([^/]+)\/title\/?$/);
  if (titlePutMatch && req.method === "PUT") {
    return handleSetTitle(ctx, titlePutMatch[1]);
  }

  // POST /api/v1/tasks/:id/compact
  const compactTaskMatch = url.match(
    /^\/api\/v1\/tasks\/([^/?]+)\/compact\/?$/,
  );
  if (compactTaskMatch && req.method === "POST") {
    return handleCompact(ctx, compactTaskMatch[1]);
  }

  // POST /api/v1/tasks/:id/clear
  const clearTaskMatch = url.match(/^\/api\/v1\/tasks\/([^/?]+)\/clear\/?$/);
  if (clearTaskMatch && req.method === "POST") {
    return handleClear(ctx, clearTaskMatch[1]);
  }

  return false;
}
