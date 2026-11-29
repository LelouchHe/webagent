import type { ServerResponse } from "node:http";
import { z } from "zod";
import type { TaskServiceCaller } from "../api/index.ts";
import { isTaskCreateError, type TaskCreateError } from "../api/index.ts";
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
  type RouteContext,
} from "./shared.ts";
import {
  handleCancelTaskRoute,
  handleDeleteTaskRoute,
} from "./task-lifecycle.ts";

const TaskCreateCoordinateSchema = z
  .object({ agentId: z.string().optional(), host: z.string().optional() })
  .passthrough();

function respondTypedCreateTaskError(
  res: ServerResponse,
  err: TaskCreateError,
): boolean {
  switch (err.kind) {
    case "input":
      json(res, HTTP_STATUS.BAD_REQUEST, {
        error: err.clientMessage,
        code: err.code,
      });
      return true;
    case "conflict":
      json(res, HTTP_STATUS.CONFLICT, { error: err.message });
      return true;
    case "deleted":
      json(res, HTTP_STATUS.NOT_FOUND, { error: err.message });
      return true;
    case "agent_not_configured":
      json(res, HTTP_STATUS.BAD_REQUEST, {
        error: `Agent ${err.agentId} is not configured`,
      });
      return true;
    case "agent_start":
      json(res, HTTP_STATUS.SERVICE_UNAVAILABLE, {
        error: err.unavailable
          ? `Agent ${err.agentId} is not available: ${err.reason}`
          : err.reason,
        agentId: err.agentId,
      });
      return true;
    case "host_not_configured":
      json(res, HTTP_STATUS.BAD_REQUEST, {
        error: `Host ${err.host} is not configured`,
      });
      return true;
    case "remote_config":
      json(res, HTTP_STATUS.BAD_REQUEST, {
        error: `Remote task creation does not support ${err.logicalId} overrides`,
      });
      return true;
    case "rejected":
      json(res, HTTP_STATUS.BAD_GATEWAY, {
        error: err.reason,
        host: err.host,
        remoteStatus: err.status,
        outcome: "rejected",
      });
      return true;
    case "not_sent":
      json(res, HTTP_STATUS.SERVICE_UNAVAILABLE, {
        error: `Remote task request was not sent: ${err.reason}`,
        host: err.host,
        outcome: "not_sent",
      });
      return true;
    case "unknown":
      json(res, HTTP_STATUS.BAD_GATEWAY, {
        error: "Remote task creation result is unknown",
        reason: err.reason,
        host: err.host,
        outcome: "unknown",
      });
      return true;
    case "partial_success":
      json(res, HTTP_STATUS.BAD_GATEWAY, {
        error:
          "Remote task was created, but the local link could not be registered",
        host: err.host,
        remoteTaskId: err.remoteTaskId,
        outcome: "partial_success",
      });
      return true;
    case "config":
      return false;
  }
}

function respondCreateTaskError(res: ServerResponse, err: unknown): void {
  if (isTaskCreateError(err) && respondTypedCreateTaskError(res, err)) {
    return;
  }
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
  const { res, url, deps } = ctx;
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
  const items = await deps.taskReads.listRestTasks({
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
  const taskId = decodeURIComponent(rawTaskId);
  const requestId = decodeURIComponent(rawRequestId);
  const result = await deps.taskPermissions.respondPermission(
    taskId,
    requestId,
    async () => {
      const parsed = await parseJsonBody<{
        optionId?: string;
        denied?: boolean;
      }>(req, readBody);
      if (!parsed.ok) return { kind: "invalid_json" };
      return {
        kind: "ok",
        optionId: parsed.body.optionId,
        denied: parsed.body.denied,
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
  const result = await deps.taskMutations.bootstrap();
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
  const { res, deps } = ctx;
  const taskId = decodeURIComponent(rawTaskId);
  const result = deps.taskMutations.archive(taskId);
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
  const { res, deps } = ctx;
  const taskId = decodeURIComponent(rawTaskId);
  const result = deps.taskMutations.unarchive(taskId);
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

async function handleCreateTask(ctx: RouteContext): Promise<void> {
  const { req, res, deps, readBody } = ctx;
  const clientOpId = getValidatedClientOpId(req);
  if (!deps.taskOps) {
    json(res, HTTP_STATUS.SERVICE_UNAVAILABLE, {
      error: "Task manager not available",
    });
    return;
  }
  let body: {
    cwd?: string;
    inheritFromTaskId?: string;
    source?: string;
    parentId?: string;
    title?: string;
    agentId?: string;
    host?: string;
  };
  try {
    const raw = JSON.parse(await readBody(req)) as unknown;
    const parsed = TaskCreateCoordinateSchema.safeParse(raw);
    if (!parsed.success) {
      const field = parsed.error.issues[0]?.path[0];
      json(res, HTTP_STATUS.BAD_REQUEST, {
        error: `${field === "host" ? "host" : "agentId"} must be a string`,
      });
      return;
    }
    body = raw as typeof body;
  } catch {
    json(res, HTTP_STATUS.BAD_REQUEST, { error: "Invalid JSON" });
    return;
  }
  const requestPrincipal = principalByRequest.get(req);
  const caller: TaskServiceCaller =
    requestPrincipal?.scope === "host"
      ? { kind: "host", name: requestPrincipal.name }
      : { kind: "user", tokenName: requestPrincipal?.name };
  try {
    const outcome = await deps.taskMutations.createFromRest(caller, {
      cwd: body.cwd,
      inheritFromTaskId: body.inheritFromTaskId,
      source: body.source,
      parentId: body.parentId,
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

async function handleTaskSubroutes(ctx: RouteContext): Promise<boolean> {
  const { req, res, url, deps, readBody } = ctx;

  // --- Permissions (task-scoped) ---
  // GET /api/v1/tasks/:id/permissions
  const permListMatch = url.match(
    /^\/api\/v1\/tasks\/([^/]+)\/permissions\/?(\?.*)?$/,
  );
  if (permListMatch && req.method === "GET") {
    const taskId = decodeURIComponent(permListMatch[1]);
    json(res, HTTP_STATUS.OK, deps.taskPermissions.listPermissions(taskId));
    return true;
  }

  // POST /api/v1/tasks/:id/permissions/:reqId
  const permActionMatch = url.match(
    /^\/api\/v1\/tasks\/([^/]+)\/permissions\/([^/?]+)\/?$/,
  );
  if (permActionMatch && req.method === "POST") {
    await handlePermissionAction(ctx, permActionMatch[1], permActionMatch[2]);
    return true;
  }

  // POST /api/v1/tasks/:id/cancel
  const cancelMatch = url.match(/^\/api\/v1\/tasks\/([^/]+)\/cancel\/?$/);
  if (cancelMatch && req.method === "POST") {
    await handleCancelTaskRoute({
      req,
      res,
      taskId: decodeURIComponent(cancelMatch[1]),
      principal: principalByRequest.get(req),
      taskMutations: deps.taskMutations,
      readBody,
      json,
    });
    return true;
  }

  // POST /api/v1/tasks/:sourceTaskId/messages
  const collaborationMessageMatch = url.match(COLLABORATION_MESSAGE_ROUTE_RE);
  if (collaborationMessageMatch && req.method === "POST") {
    await handleCollaborationMessageRoute({
      req,
      res,
      sourceTaskId: decodeURIComponent(collaborationMessageMatch[1]),
      principal: principalByRequest.get(req),
      taskMutations: deps.taskMutations,
      readBody,
      json,
    });
    return true;
  }

  // POST /api/v1/tasks/bootstrap
  if (url === "/api/v1/tasks/bootstrap" && req.method === "POST") {
    await handleBootstrap(ctx);
    return true;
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

export async function handleTaskRoutes(ctx: RouteContext): Promise<boolean> {
  const { req, res, url, path, requestParams, deps } = ctx;

  // GET /api/v1/tasks
  if (
    url.startsWith("/api/v1/tasks") &&
    !url.slice("/api/v1/tasks".length).match(/^\//) &&
    req.method === "GET"
  ) {
    await handleListTasks(ctx);
    return true;
  }

  if (await handleTaskSubroutes(ctx)) return true;

  // --- Task CRUD: /api/v1/tasks/:id ---
  const taskIdMatch = path.match(/^\/api\/v1\/tasks\/([^/]+)\/?$/);
  if (taskIdMatch) {
    const taskId = decodeURIComponent(taskIdMatch[1]);

    // GET /api/v1/tasks/:id
    if (req.method === "GET") {
      const warm = requestParams.get("warm") === "1";
      const result = deps.taskReads.getDetail({
        caller: toHttpCaller(principalByRequest.get(req)),
        taskId,
        warm,
      });
      if (result.kind === "not_found") {
        json(res, HTTP_STATUS.NOT_FOUND, { error: "Task not found" });
        return true;
      }
      json(res, HTTP_STATUS.OK, result.data, req);
      return true;
    }

    // DELETE /api/v1/tasks/:id
    if (req.method === "DELETE") {
      await handleDeleteTaskRoute({
        req,
        res,
        taskId,
        principal: getPrincipal(req),
        clientOpId: getValidatedClientOpId(req),
        taskMutations: deps.taskMutations,
        json,
      });
      return true;
    }
  }

  // POST /api/v1/tasks (create new task)
  if (url === "/api/v1/tasks" && req.method === "POST") {
    await handleCreateTask(ctx);
    return true;
  }

  return false;
}
