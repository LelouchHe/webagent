import { HTTP_STATUS } from "../http-status.ts";
import { getValidatedClientOpId, isOpsClaimedRequest } from "./ops-adapter.ts";
import { json, parseJsonBody, type RouteContext } from "./shared.ts";

async function handlePrompt(
  ctx: RouteContext,
  rawTaskId: string,
): Promise<void> {
  const { req, res, deps, readBody } = ctx;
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

  await deps.taskPrompt.submitPrompt({
    taskId,
    opId,
    cancellation,
    readInput: async () => {
      try {
        const raw = await readBody(req);
        const body = JSON.parse(raw) as {
          text?: string;
          attachments?: unknown;
        };
        return { kind: "ok", body };
      } catch {
        return requestState.aborted
          ? { kind: "aborted" }
          : { kind: "invalid_json" };
      }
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
  const taskId = decodeURIComponent(rawTaskId);
  const result = await deps.taskBash.startBash(taskId, async () => {
    const parsed = await parseJsonBody<{ command?: string }>(req, readBody);
    return parsed.ok
      ? { kind: "ok", command: parsed.body.command }
      : { kind: "invalid_json" };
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
  const taskId = decodeURIComponent(rawTaskId);
  const configId = decodeURIComponent(rawConfigId).replace(/-/g, "_");
  const result = await deps.taskMutations.setConfig(
    taskId,
    configId,
    async () => {
      const parsed = await parseJsonBody<{ value?: string | boolean }>(
        req,
        readBody,
      );
      return parsed.ok
        ? { kind: "ok", value: parsed.body.value }
        : { kind: "invalid_json" };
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
  const taskId = decodeURIComponent(rawTaskId);
  const result = await deps.taskMutations.setTitle(taskId, async () => {
    const parsed = await parseJsonBody<{ value?: string }>(req, readBody);
    return parsed.ok
      ? { kind: "ok", value: parsed.body.value }
      : { kind: "invalid_json" };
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
  const taskId = decodeURIComponent(rawTaskId);
  const result = await deps.taskCompact.compact(
    taskId,
    async () => {
      try {
        const body = JSON.parse(await readBody(req)) as {
          prompt?: unknown;
        };
        return { kind: "ok", prompt: body.prompt };
      } catch {
        return { kind: "invalid_json" };
      }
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
  const taskId = decodeURIComponent(rawTaskId);
  const result = await deps.taskMutations.clear(taskId, async () => {
    let body: { cwd?: string; agentId?: unknown } = {};
    try {
      const raw = await readBody(req);
      if (raw) {
        body = JSON.parse(raw) as {
          cwd?: string;
          agentId?: unknown;
        };
      }
    } catch {
      return { kind: "invalid_json" };
    }
    return { kind: "ok", cwd: body.cwd, agentId: body.agentId };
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

export async function handleTaskWriteRoutes(
  ctx: RouteContext,
): Promise<boolean> {
  const { req, res, url, deps } = ctx;

  // POST /api/v1/tasks/:id/prompt
  const promptMatch = url.match(
    /^\/api\/v1\/tasks\/([^/]+)\/prompt\/?(\?.*)?$/,
  );
  if (promptMatch && req.method === "POST") {
    await handlePrompt(ctx, promptMatch[1]);
    return true;
  }

  // POST /api/v1/tasks/:id/bash
  const bashMatch = url.match(/^\/api\/v1\/tasks\/([^/]+)\/bash\/?$/);
  if (bashMatch && req.method === "POST") {
    await handleBash(ctx, bashMatch[1]);
    return true;
  }

  // POST /api/v1/tasks/:id/bash/cancel
  const bashCancelMatch = url.match(
    /^\/api\/v1\/tasks\/([^/]+)\/bash\/cancel\/?$/,
  );
  if (bashCancelMatch && req.method === "POST") {
    const taskId = decodeURIComponent(bashCancelMatch[1]);
    const result = deps.taskBash.cancelBash(taskId);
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
    await handleSetConfig(ctx, configPutMatch[1], configPutMatch[2]);
    return true;
  }

  // PUT /api/v1/tasks/:id/title
  const titlePutMatch = url.match(/^\/api\/v1\/tasks\/([^/]+)\/title\/?$/);
  if (titlePutMatch && req.method === "PUT") {
    await handleSetTitle(ctx, titlePutMatch[1]);
    return true;
  }

  // POST /api/v1/tasks/:id/compact
  const compactTaskMatch = url.match(
    /^\/api\/v1\/tasks\/([^/?]+)\/compact\/?$/,
  );
  if (compactTaskMatch && req.method === "POST") {
    await handleCompact(ctx, compactTaskMatch[1]);
    return true;
  }

  // POST /api/v1/tasks/:id/clear
  const clearTaskMatch = url.match(/^\/api\/v1\/tasks\/([^/?]+)\/clear\/?$/);
  if (clearTaskMatch && req.method === "POST") {
    await handleClear(ctx, clearTaskMatch[1]);
    return true;
  }

  return false;
}
