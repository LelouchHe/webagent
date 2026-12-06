import type { ServerResponse } from "node:http";
import type { TaskCreateFailure } from "../api/index.ts";
import {
  CreateChildTaskRequestSchema,
  CreateTaskRequestSchema,
  PermissionActionRequestSchema,
  type CreateChildTaskRequest,
  type CreateTaskRequest,
} from "../contracts/index.ts";
import { HTTP_STATUS } from "../http-status.ts";
import { handleCollaborationMessageRoute } from "./collaboration-messages-route.ts";
import { handleTaskAgentReload } from "./reload.ts";
import {
  COLLABORATION_MESSAGE_ROUTE_RE,
  getValidatedClientOpId,
  TASK_CREATE_ACTION_PATH_RE,
} from "./ops-adapter.ts";
import {
  getPrincipal,
  json,
  parseJsonBody,
  principalByRequest,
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
    case "config": {
      const code =
        err.reason === "invalid"
          ? "invalid_config_value"
          : "unsupported_config";
      json(res, HTTP_STATUS.BAD_REQUEST, {
        error:
          err.reason === "invalid"
            ? `Agent ${err.agentId} does not accept ${err.logicalId} "${err.requestedValue}"; supported: ${err.supportedValues.join(", ")}`
            : `Agent ${err.agentId} did not report a ${err.logicalId} option for this session`,
        code,
        logicalId: err.logicalId,
        supportedValues: err.supportedValues,
        currentValue: err.currentValue,
      });
      return;
    }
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
  } else if (err instanceof Error && err.name === "TaskNotFoundError") {
    json(res, HTTP_STATUS.NOT_FOUND, { error: msg });
  } else if (
    err instanceof Error &&
    (err.name === "InvalidTaskDirectoryError" ||
      err.name === "RelativeTaskDirectoryError")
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

async function handleArchive(
  ctx: RouteContext,
  rawTaskId: string,
): Promise<void> {
  const { req, res, deps } = ctx;
  const caller = toUserCaller(principalByRequest.get(req));
  const taskId = decodeURIComponent(rawTaskId);
  const result = await deps.taskOps.archive(caller, taskId);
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

async function handleUnarchive(
  ctx: RouteContext,
  rawTaskId: string,
): Promise<void> {
  const { req, res, deps } = ctx;
  const caller = toUserCaller(principalByRequest.get(req));
  const taskId = decodeURIComponent(rawTaskId);
  const result = await deps.taskOps.unarchive(caller, taskId);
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
        ...(result.originalParentRemote
          ? { originalParentRemote: result.originalParentRemote }
          : {}),
      });
      return;
  }
}

function formatCreateBodyError(field: PropertyKey | undefined): string {
  if (field === "agentId") {
    return "agentId must be a string";
  }
  return "Invalid task create request body";
}

function parseCreateTaskBody(
  rawText: string,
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
    return {
      ok: false,
      payload: { error: formatCreateBodyError(parsed.error.issues[0].path[0]) },
    };
  }
  if (
    typeof parsed.data.parentId === "string" &&
    parsed.data.parentId.trim() === ""
  ) {
    return {
      ok: false,
      payload: {
        error: "parentId must be a non-empty string",
        code: "external_parent_required",
      },
    };
  }
  return { ok: true, body: parsed.data };
}

function parseCreateChildTaskBody(
  rawText: string,
):
  | { ok: true; body: CreateChildTaskRequest }
  | { ok: false; payload: { error: string; code?: string } } {
  let raw: unknown;
  try {
    raw = JSON.parse(rawText) as unknown;
  } catch {
    return { ok: false, payload: { error: "Invalid JSON" } };
  }
  const parsed = CreateChildTaskRequestSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      payload: { error: formatCreateBodyError(parsed.error.issues[0].path[0]) },
    };
  }
  return { ok: true, body: parsed.data };
}

function parseActionCreateHost(
  params: URLSearchParams,
):
  | { ok: true; host: string | undefined }
  | { ok: false; payload: { error: string; code: string } } {
  const values = params.getAll("host");
  if (values.length === 0) return { ok: true, host: undefined };
  if (values.length > 1 || values[0].trim() === "") {
    return {
      ok: false,
      payload: {
        error: "host must be a non-empty string",
        code: "invalid_remote_host",
      },
    };
  }
  return { ok: true, host: values[0] };
}

async function executeCreateTask(
  ctx: RouteContext,
  input: {
    cwd?: string;
    source?: string;
    parentId?: string;
    title?: string;
    agentId?: string;
    model?: string;
    thinking?: string;
    host: string | null | undefined;
  },
): Promise<void> {
  const { req, res, deps } = ctx;
  const clientOpId = getValidatedClientOpId(req);
  const caller = toUserCaller(principalByRequest.get(req));
  try {
    const outcome = await deps.taskOps.createFromRest(caller, {
      ...input,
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
      model: created.task.model,
      thinking: created.task.thinking,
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

async function handleCreateTask(ctx: RouteContext): Promise<void> {
  const { req, res, deps, readBody } = ctx;
  if (!deps.taskOps.executionAvailable) {
    json(res, HTTP_STATUS.SERVICE_UNAVAILABLE, {
      error: "Task manager not available",
    });
    return;
  }
  const parsedBody = parseCreateTaskBody(await readBody(req));
  if (!parsedBody.ok) {
    json(res, HTTP_STATUS.BAD_REQUEST, parsedBody.payload);
    return;
  }
  const body = parsedBody.body;
  // Collection create always runs locally on this instance and allows external parents.
  await executeCreateTask(ctx, {
    cwd: body.cwd,
    source: body.source,
    parentId: body.parentId ?? undefined,
    title: body.title,
    agentId: body.agentId,
    model: body.model,
    thinking: body.thinking,
    host: null,
  });
}

async function handleCreateChildTask(
  ctx: RouteContext,
  parentId: string,
): Promise<void> {
  const { req, res, requestParams, deps, readBody } = ctx;
  if (!deps.taskOps.executionAvailable) {
    json(res, HTTP_STATUS.SERVICE_UNAVAILABLE, {
      error: "Task manager not available",
    });
    return;
  }
  const parsedHost = parseActionCreateHost(requestParams);
  if (!parsedHost.ok) {
    json(res, HTTP_STATUS.BAD_REQUEST, parsedHost.payload);
    return;
  }
  const parsedBody = parseCreateChildTaskBody(await readBody(req));
  if (!parsedBody.ok) {
    json(res, HTTP_STATUS.BAD_REQUEST, parsedBody.payload);
    return;
  }
  const body = parsedBody.body;
  // Action create requires a live local parent on owner N (external parent disallowed).
  await executeCreateTask(ctx, {
    cwd: body.cwd,
    source: body.source,
    parentId,
    title: body.title,
    agentId: body.agentId,
    model: body.model,
    thinking: body.thinking,
    host: parsedHost.host,
  });
}

function handleTaskSubroutes(ctx: RouteContext): RouteDispatchResult {
  const { req, res, url, path, deps, readBody } = ctx;

  // POST /api/v1/tasks/:id/create[?host=H]
  const createActionMatch = path.match(TASK_CREATE_ACTION_PATH_RE);
  if (createActionMatch && req.method === "POST") {
    let parentId: string;
    try {
      parentId = decodeURIComponent(createActionMatch[1]);
    } catch {
      json(res, HTTP_STATUS.BAD_REQUEST, { error: "Invalid URL encoding" });
      return true;
    }
    return handleCreateChildTask(ctx, parentId);
  }

  // --- Permissions (task-scoped) ---
  // GET /api/v1/tasks/:id/permissions
  const permListMatch = url.match(
    /^\/api\/v1\/tasks\/([^/]+)\/permissions\/?(\?.*)?$/,
  );
  if (permListMatch && req.method === "GET") {
    const caller = toUserCaller(principalByRequest.get(req));
    const taskId = decodeURIComponent(permListMatch[1]);
    return (async () => {
      json(
        res,
        HTTP_STATUS.OK,
        await deps.taskOps.listPermissions(caller, taskId),
      );
    })();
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
      taskOps: deps.taskOps,
      readBody,
      json,
    });
  }

  // POST /api/v1/tasks/:id/reload
  const reloadMatch = url.match(/^\/api\/v1\/tasks\/([^/]+)\/reload\/?$/);
  if (reloadMatch && req.method === "POST") {
    return handleTaskAgentReload(ctx, reloadMatch[1]);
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
    return handleArchive(ctx, archiveMatch[1]);
  }

  // POST /api/v1/tasks/:id/unarchive
  const unarchiveMatch = url.match(
    /^\/api\/v1\/tasks\/([^/]+)\/unarchive\/?(?:\?.*)?$/,
  );
  if (unarchiveMatch && req.method === "POST") {
    return handleUnarchive(ctx, unarchiveMatch[1]);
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
      return (async () => {
        const result = await deps.taskOps.getDetail(
          toUserCaller(principalByRequest.get(req)),
          { taskId, warm },
        );
        if (result.kind === "not_found") {
          json(res, HTTP_STATUS.NOT_FOUND, { error: "Task not found" });
          return;
        }
        json(res, HTTP_STATUS.OK, result.data, req);
      })();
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
