import type { ServerResponse } from "node:http";
import type {
  HostCaller,
  TaskCreateFailure,
  UserCaller,
} from "../api/index.ts";
import {
  CreateTaskRequestSchema,
  PermissionActionRequestSchema,
  type CreateTaskRequest,
} from "../contracts/index.ts";
import { HTTP_STATUS } from "../http-status.ts";
import { handleCollaborationMessageRoute } from "./collaboration-messages-route.ts";
import {
  COLLABORATION_MESSAGE_ROUTE_RE,
  getValidatedClientOpId,
} from "./ops-adapter.ts";
import {
  getPrincipal,
  json,
  parseJsonBody,
  principalByRequest,
  toHttpCaller,
  toUserCaller,
  type RouteContext,
  type RouteDispatchResult,
} from "./shared.ts";
import {
  handleCancelTaskRoute,
  handleDeleteTaskRoute,
} from "./task-lifecycle.ts";

function respondCreateTaskFailure(
  res: ServerResponse,
  err: TaskCreateFailure,
): void {
  switch (err.kind) {
    case "input":
      json(res, HTTP_STATUS.BAD_REQUEST, {
        error: err.clientMessage,
        code: err.code,
      });
      return;
    case "conflict":
      json(res, HTTP_STATUS.CONFLICT, { error: err.message });
      return;
    case "deleted":
      json(res, HTTP_STATUS.NOT_FOUND, { error: err.message });
      return;
    case "agent_not_configured":
      json(res, HTTP_STATUS.BAD_REQUEST, {
        error: `Agent ${err.agentId} is not configured`,
      });
      return;
    case "agent_start":
      json(res, HTTP_STATUS.SERVICE_UNAVAILABLE, {
        error: err.unavailable
          ? `Agent ${err.agentId} is not available: ${err.reason}`
          : err.reason,
        agentId: err.agentId,
      });
      return;
    case "host_not_configured":
      json(res, HTTP_STATUS.BAD_REQUEST, {
        error: `Host ${err.host} is not configured`,
      });
      return;
    case "remote_config":
      json(res, HTTP_STATUS.BAD_REQUEST, {
        error: `Remote task creation does not support ${err.logicalId} overrides`,
      });
      return;
    case "rejected":
      json(res, HTTP_STATUS.BAD_GATEWAY, {
        error: err.reason,
        host: err.host,
        remoteStatus: err.status,
        outcome: "rejected",
      });
      return;
    case "not_sent":
      json(res, HTTP_STATUS.SERVICE_UNAVAILABLE, {
        error: `Remote task request was not sent: ${err.reason}`,
        host: err.host,
        outcome: "not_sent",
      });
      return;
    case "unknown":
      json(res, HTTP_STATUS.BAD_GATEWAY, {
        error: "Remote task creation result is unknown",
        reason: err.reason,
        host: err.host,
        outcome: "unknown",
      });
      return;
    case "partial_success":
      json(res, HTTP_STATUS.BAD_GATEWAY, {
        error:
          "Remote task was created, but the local link could not be registered",
        host: err.host,
        remoteTaskId: err.remoteTaskId,
        outcome: "partial_success",
      });
      return;
    case "parent_not_found":
      json(res, HTTP_STATUS.BAD_REQUEST, { error: "Parent task not found" });
      return;
    case "config":
      json(res, HTTP_STATUS.INTERNAL_SERVER_ERROR, {
        error: "task_config_override_failed",
      });
      return;
    case "execution_replaced":
    case "target_not_allowed":
    case "task_not_found":
      json(res, HTTP_STATUS.INTERNAL_SERVER_ERROR, { error: err.kind });
      return;
  }
}

function respondCreateTaskError(res: ServerResponse, err: unknown): void {
  const msg = err instanceof Error ? err.message : String(err);
  if (msg === "parent_not_found") {
    json(res, HTTP_STATUS.BAD_REQUEST, { error: "Parent task not found" });
  } else if (
    err instanceof Error &&
    (err.name === "InvalidTaskDirectoryError" ||
      err.name === "RelativeTaskDirectoryError" ||
      err.name === "TaskNotFoundError")
  ) {
    json(res, HTTP_STATUS.BAD_REQUEST, { error: msg });
  } else if (err instanceof Error && err.name === "TaskTreeBusyError") {
    json(res, HTTP_STATUS.CONFLICT, { error: msg });
  } else if (
    msg.includes("UNIQUE constraint failed: tasks.parent_id, tasks.title")
  ) {
    json(res, HTTP_STATUS.BAD_REQUEST, {
      error: "A sibling task already has that title",
    });
  } else {
    json(res, HTTP_STATUS.INTERNAL_SERVER_ERROR, { error: msg });
  }
}

async function handleListTasks(ctx: RouteContext): Promise<void> {
  const { req, res, url, deps } = ctx;
  const caller = toUserCaller(principalByRequest.get(req));
  if (!caller) {
    json(res, HTTP_STATUS.FORBIDDEN, { error: "Forbidden" });
    return;
  }
  const params = new URLSearchParams(url.split("?")[1] ?? "");
  const source = params.get("source") ?? undefined;
  const agentFilter = params.get("agent") ?? undefined;
  const archivedParam = params.get("archived");
  let archivedFilter = false;
  if (archivedParam !== null) {
    if (archivedParam === "true") archivedFilter = true;
    else if (archivedParam !== "false") {
      json(res, HTTP_STATUS.BAD_REQUEST, {
        error: "archived must be 'true' or 'false'",
      });
      return;
    }
  }
  const items = await deps.taskOps.listRestTasks(caller, {
    source,
    agentId: agentFilter,
    archived: archivedFilter,
  });
  res.end(JSON.stringify(items));
}

async function handlePermissionAction(
  ctx: RouteContext,
  rawTaskId: string,
  rawRequestId: string,
): Promise<void> {
  const { req, res, deps, readBody } = ctx;
  const caller = toUserCaller(principalByRequest.get(req));
  if (!caller) {
    json(res, HTTP_STATUS.FORBIDDEN, { error: "Forbidden" });
    return;
  }
  const taskId = decodeURIComponent(rawTaskId);
  const requestId = decodeURIComponent(rawRequestId);
  const result = await deps.taskOps.respondPermission(
    caller,
    taskId,
    requestId,
    async () => {
      const parsed = await parseJsonBody<unknown>(req, readBody);
      if (!parsed.ok) return { kind: "invalid_json" };
      const validated = PermissionActionRequestSchema.safeParse(parsed.body);
      if (!validated.success) {
        return {
          kind: "invalid_input",
          message: "Invalid permission request body",
        };
      }
      return {
        kind: "ok",
        optionId: validated.data.optionId,
        denied: validated.data.denied,
      };
    },
  );
  switch (result.kind) {
    case "ok":
      json(res, HTTP_STATUS.OK, { ok: true });
      return;
    case "not_found":
      json(res, HTTP_STATUS.NOT_FOUND, {
        error: "Permission not found",
      });
      return;
    case "task_mismatch":
      json(res, HTTP_STATUS.BAD_REQUEST, { error: "Task ID mismatch" });
      return;
    case "agent_not_ready":
      json(res, HTTP_STATUS.SERVICE_UNAVAILABLE, {
        error: "Agent not ready yet",
      });
      return;
    case "invalid_input":
      json(res, HTTP_STATUS.BAD_REQUEST, { error: result.message });
      return;
    case "execution_replaced":
      json(res, HTTP_STATUS.CONFLICT, {
        error: "Permission belongs to a replaced execution",
      });
      return;
  }
}

async function handleBootstrap(ctx: RouteContext): Promise<void> {
  const { req, res, deps } = ctx;
  const caller = toUserCaller(principalByRequest.get(req));
  if (!caller) {
    json(res, HTTP_STATUS.FORBIDDEN, { error: "Forbidden" });
    return;
  }
  const result = await deps.taskOps.bootstrap(caller);
  switch (result.kind) {
    case "manager_unavailable":
      json(res, HTTP_STATUS.SERVICE_UNAVAILABLE, {
        error: "Task manager not available",
      });
      return;
    case "failed":
      json(res, HTTP_STATUS.INTERNAL_SERVER_ERROR, {
        error: result.message,
      });
      return;
    case "ok":
      json(res, HTTP_STATUS.OK, {
        ...result.data,
        clientOpId: getValidatedClientOpId(req) ?? undefined,
      });
      return;
  }
}

function handleArchive(ctx: RouteContext, rawTaskId: string): void {
  const { req, res, deps } = ctx;
  const caller = toUserCaller(principalByRequest.get(req));
  if (!caller) {
    json(res, HTTP_STATUS.FORBIDDEN, { error: "Forbidden" });
    return;
  }
  const taskId = decodeURIComponent(rawTaskId);
  const result = deps.taskOps.archive(caller, taskId);
  switch (result.kind) {
    case "not_found":
      json(res, HTTP_STATUS.NOT_FOUND, { error: "Task not found" });
      return;
    case "cannot_archive_root":
      json(res, HTTP_STATUS.BAD_REQUEST, {
        error: "Root cannot be archived",
      });
      return;
    case "failed":
      json(res, HTTP_STATUS.INTERNAL_SERVER_ERROR, {
        error: result.message,
      });
      return;
    case "ok":
      json(res, HTTP_STATUS.OK, {
        status: result.status,
        taskId: result.taskId,
        parentId: result.parentId,
        parentPath: result.parentPath,
        pendingAccount: result.pendingAccount,
      });
      return;
  }
}

function handleUnarchive(ctx: RouteContext, rawTaskId: string): void {
  const { req, res, deps } = ctx;
  const caller = toUserCaller(principalByRequest.get(req));
  if (!caller) {
    json(res, HTTP_STATUS.FORBIDDEN, { error: "Forbidden" });
    return;
  }
  const taskId = decodeURIComponent(rawTaskId);
  const result = deps.taskOps.unarchive(caller, taskId);
  switch (result.kind) {
    case "not_found":
      json(res, HTTP_STATUS.NOT_FOUND, { error: "Task not found" });
      return;
    case "not_archived":
      json(res, HTTP_STATUS.BAD_REQUEST, {
        error: "Only an archived tree top can be unarchived",
      });
      return;
    case "conflict":
      json(res, HTTP_STATUS.CONFLICT, {
        error: result.message,
        reason: result.reason,
      });
      return;
    case "failed":
      json(res, HTTP_STATUS.INTERNAL_SERVER_ERROR, {
        error: result.message,
      });
      return;
    case "ok":
      json(res, HTTP_STATUS.OK, {
        status: result.status,
        taskId: result.taskId,
        parentId: result.parentId,
        parentPath: result.parentPath,
      });
      return;
  }
}

function parseCreateTaskBody(
  rawText: string,
  isHostScope: boolean,
):
  | { ok: true; body: CreateTaskRequest }
  | { ok: false; payload: { error: string; code?: string } } {
  let raw: unknown;
  try {
    raw = JSON.parse(rawText) as unknown;
  } catch {
    return { ok: false, payload: { error: "Invalid JSON" } };
  }
  const parsed = CreateTaskRequestSchema.safeParse(raw);
  if (!parsed.success) {
    const field = parsed.error.issues[0]?.path[0];
    if (field === "parentId" && isHostScope) {
      return {
        ok: false,
        payload: {
          error: "Host task creation requires a non-empty parentId",
          code: "external_parent_required",
        },
      };
    }
    return {
      ok: false,
      payload: {
        error:
          field === "host"
            ? "host must be a string"
            : field === "agentId"
              ? "agentId must be a string"
              : "Invalid task create request body",
      },
    };
  }
  return { ok: true, body: parsed.data };
}

async function handleCreateTask(ctx: RouteContext): Promise<void> {
  const { req, res, deps, readBody } = ctx;
  const clientOpId = getValidatedClientOpId(req);
  if (!deps.taskOps.executionAvailable) {
    json(res, HTTP_STATUS.SERVICE_UNAVAILABLE, {
      error: "Task manager not available",
    });
    return;
  }
  const requestPrincipal = principalByRequest.get(req);
  const parsedBody = parseCreateTaskBody(
    await readBody(req),
    requestPrincipal?.scope === "host",
  );
  if (!parsedBody.ok) {
    json(res, HTTP_STATUS.BAD_REQUEST, parsedBody.payload);
    return;
  }
  const body = parsedBody.body;
  const caller: UserCaller | HostCaller =
    requestPrincipal?.scope === "host"
      ? { kind: "host", name: requestPrincipal.name }
      : { kind: "user", tokenName: requestPrincipal?.name };
  try {
    const outcome = await deps.taskOps.createFromRest(caller, {
      cwd: body.cwd,
      inheritFromTaskId: body.inheritFromTaskId ?? undefined,
      source: body.source,
      parentId: body.parentId ?? undefined,
      title: body.title,
      agentId: body.agentId,
      host: body.host,
      opId: clientOpId,
    });
    if (outcome.kind === "manager_unavailable") {
      json(res, HTTP_STATUS.SERVICE_UNAVAILABLE, {
        error: "Task manager not available",
      });
      return;
    }
    if (outcome.kind === "invalid_input") {
      json(res, HTTP_STATUS.BAD_REQUEST, { error: outcome.message });
      return;
    }
    if (outcome.kind !== "created") {
      respondCreateTaskFailure(res, outcome);
      return;
    }
    const created = outcome.result;
    const session = created.session;
    if (!session) throw new Error("missing_create_session");
    json(res, HTTP_STATUS.CREATED, {
      id: created.task.id,
      cwd: created.task.cwd,
      cwdDisplay: session.cwdDisplay,
      parentId: created.task.parentId,
      parentAgentId: session.parentAgentId,
      agentId: created.task.agentId,
      title: created.task.title,
      ...(requestPrincipal?.scope === "host"
        ? {
            model: created.task.model,
            thinking: created.task.thinking,
          }
        : {}),
      workflowStatus: created.task.workflowStatus,
      source: created.task.source,
      configOptions: session.configOptions,
      agentCommands: session.agentCommands,
      clientOpId: clientOpId ?? undefined,
    });
  } catch (err) {
    respondCreateTaskError(res, err);
  }
}

function handleTaskSubroutes(ctx: RouteContext): RouteDispatchResult {
  const { req, res, url, deps, readBody } = ctx;

  // --- Permissions (task-scoped) ---
  // GET /api/v1/tasks/:id/permissions
  const permListMatch = url.match(
    /^\/api\/v1\/tasks\/([^/]+)\/permissions\/?(\?.*)?$/,
  );
  if (permListMatch && req.method === "GET") {
    const caller = toUserCaller(principalByRequest.get(req));
    if (!caller) {
      json(res, HTTP_STATUS.FORBIDDEN, { error: "Forbidden" });
      return true;
    }
    const taskId = decodeURIComponent(permListMatch[1]);
    json(res, HTTP_STATUS.OK, deps.taskOps.listPermissions(caller, taskId));
    return true;
  }

  // POST /api/v1/tasks/:id/permissions/:reqId
  const permActionMatch = url.match(
    /^\/api\/v1\/tasks\/([^/]+)\/permissions\/([^/?]+)\/?$/,
  );
  if (permActionMatch && req.method === "POST") {
    return handlePermissionAction(ctx, permActionMatch[1], permActionMatch[2]);
  }

  // POST /api/v1/tasks/:id/cancel
  const cancelMatch = url.match(/^\/api\/v1\/tasks\/([^/]+)\/cancel\/?$/);
  if (cancelMatch && req.method === "POST") {
    return handleCancelTaskRoute({
      req,
      res,
      taskId: decodeURIComponent(cancelMatch[1]),
      principal: principalByRequest.get(req),
      taskOps: deps.taskOps,
      readBody,
      json,
    });
  }

  // POST /api/v1/tasks/:sourceTaskId/messages
  const collaborationMessageMatch = url.match(COLLABORATION_MESSAGE_ROUTE_RE);
  if (collaborationMessageMatch && req.method === "POST") {
    return handleCollaborationMessageRoute({
      req,
      res,
      sourceTaskId: decodeURIComponent(collaborationMessageMatch[1]),
      principal: principalByRequest.get(req),
      taskOps: deps.taskOps,
      readBody,
      json,
    });
  }

  // POST /api/v1/tasks/bootstrap
  if (url === "/api/v1/tasks/bootstrap" && req.method === "POST") {
    return handleBootstrap(ctx);
  }

  // POST /api/v1/tasks/:id/archive
  const archiveMatch = url.match(
    /^\/api\/v1\/tasks\/([^/]+)\/archive\/?(?:\?.*)?$/,
  );
  if (archiveMatch && req.method === "POST") {
    handleArchive(ctx, archiveMatch[1]);
    return true;
  }

  // POST /api/v1/tasks/:id/unarchive
  const unarchiveMatch = url.match(
    /^\/api\/v1\/tasks\/([^/]+)\/unarchive\/?(?:\?.*)?$/,
  );
  if (unarchiveMatch && req.method === "POST") {
    handleUnarchive(ctx, unarchiveMatch[1]);
    return true;
  }

  return false;
}

export function handleTaskRoutes(ctx: RouteContext): RouteDispatchResult {
  const { req, res, url, path, requestParams, deps } = ctx;

  // GET /api/v1/tasks
  if (
    url.startsWith("/api/v1/tasks") &&
    !url.slice("/api/v1/tasks".length).match(/^\//) &&
    req.method === "GET"
  ) {
    return handleListTasks(ctx);
  }

  const subrouteMatch = handleTaskSubroutes(ctx);
  if (subrouteMatch) return subrouteMatch;

  // --- Task CRUD: /api/v1/tasks/:id ---
  const taskIdMatch = path.match(/^\/api\/v1\/tasks\/([^/]+)\/?$/);
  if (taskIdMatch) {
    const taskId = decodeURIComponent(taskIdMatch[1]);

    // GET /api/v1/tasks/:id
    if (req.method === "GET") {
      const warm = requestParams.get("warm") === "1";
      const result = deps.taskOps.getDetail(
        toHttpCaller(principalByRequest.get(req)),
        { taskId, warm },
      );
      if (result.kind === "not_found") {
        json(res, HTTP_STATUS.NOT_FOUND, { error: "Task not found" });
        return true;
      }
      json(res, HTTP_STATUS.OK, result.data, req);
      return true;
    }

    // DELETE /api/v1/tasks/:id
    if (req.method === "DELETE") {
      return handleDeleteTaskRoute({
        req,
        res,
        taskId,
        principal: getPrincipal(req),
        clientOpId: getValidatedClientOpId(req),
        taskOps: deps.taskOps,
        json,
      });
    }
  }

  // POST /api/v1/tasks (create new task)
  if (url === "/api/v1/tasks" && req.method === "POST") {
    return handleCreateTask(ctx);
  }

  return false;
}
