import type { IncomingMessage, ServerResponse } from "node:http";
import type {
  DeleteTaskResult,
  TaskCancelOutcome,
  TaskOps,
} from "../api/index.ts";
import type { TokenRecord } from "../auth-store.ts";
import {
  HostCancelBodySchema,
  type HostCancelBody,
} from "../contracts/index.ts";
import { HTTP_STATUS } from "../http-status.ts";

export function cancelHttpStatus(status: TaskCancelOutcome["status"]): number {
  return status === "cancelling" || status === "superseded"
    ? HTTP_STATUS.ACCEPTED
    : HTTP_STATUS.OK;
}

type ParsedCancelBody =
  | { kind: "normal" }
  | { kind: "external"; actor: HostCancelBody }
  | { kind: "invalid" };

function parseCancelBody(raw: string): ParsedCancelBody {
  const trimmed = raw.trim();
  if (!trimmed) return { kind: "normal" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed) as unknown;
  } catch {
    return { kind: "invalid" };
  }
  if (
    parsed !== null &&
    typeof parsed === "object" &&
    !Array.isArray(parsed) &&
    Object.keys(parsed).length === 0
  ) {
    return { kind: "normal" };
  }
  const result = HostCancelBodySchema.safeParse(parsed);
  return result.success
    ? { kind: "external", actor: result.data }
    : { kind: "invalid" };
}

export interface CancelTaskRouteContext {
  req: IncomingMessage;
  res: ServerResponse;
  taskId: string;
  principal?: TokenRecord;
  taskOps: Pick<TaskOps, "cancel">;
  readBody: (req: IncomingMessage) => Promise<string>;
  json: (
    res: ServerResponse,
    status: number,
    data: unknown,
    req?: IncomingMessage,
  ) => void;
}

export async function handleCancelTaskRoute(
  ctx: CancelTaskRouteContext,
): Promise<void> {
  const { req, res, taskId, principal, taskOps, readBody, json } = ctx;
  const parsedBody = parseCancelBody(await readBody(req));
  if (parsedBody.kind === "invalid") {
    json(res, HTTP_STATUS.BAD_REQUEST, {
      error: "Invalid cancel request body",
    });
    return;
  }
  let result;
  if (parsedBody.kind === "external") {
    if (!principal) {
      json(res, HTTP_STATUS.UNAUTHORIZED, { error: "Unauthorized" });
      return;
    }
    result = await taskOps.cancel({
      kind: "host",
      hostName: principal.name,
      taskId,
      actor: parsedBody.actor,
    });
  } else {
    result = await taskOps.cancel({
      kind: "user",
      taskId,
    });
  }

  switch (result.kind) {
    case "ok":
      json(res, cancelHttpStatus(result.outcome.status), {
        ok: true,
        status: result.outcome.status,
      });
      return;
    case "agent_not_ready":
      json(res, HTTP_STATUS.SERVICE_UNAVAILABLE, {
        error: "Agent not ready yet",
      });
      return;
    case "not_found":
      json(res, HTTP_STATUS.NOT_FOUND, { error: "Task not found" });
      return;
    case "remote_rejected":
      if (result.remoteStatus === HTTP_STATUS.NOT_FOUND) {
        json(res, HTTP_STATUS.NOT_FOUND, { error: "Task not found" });
        return;
      }
      json(res, result.remoteStatus, {
        error: result.reason,
        host: result.host,
        remoteStatus: result.remoteStatus,
        outcome: "rejected",
      });
      return;
    case "remote_unknown":
      json(res, HTTP_STATUS.BAD_GATEWAY, {
        error: "Remote task cancel result is unknown",
        reason: result.reason,
        host: result.host,
        outcome: "unknown",
      });
      return;
    case "execution_replaced":
    case "target_not_allowed":
      json(res, HTTP_STATUS.FORBIDDEN, { error: result.kind });
      return;
  }
}

export interface DeleteTaskRouteContext {
  req: IncomingMessage;
  res: ServerResponse;
  taskId: string;
  principal?: TokenRecord;
  clientOpId: string | null;
  taskOps: Pick<TaskOps, "delete">;
  json: (
    res: ServerResponse,
    status: number,
    data: unknown,
    req?: IncomingMessage,
  ) => void;
}

function respondDeleteError(
  ctx: DeleteTaskRouteContext,
  result: Exclude<
    DeleteTaskResult,
    { kind: "deleted" } | { kind: "root_replaced" }
  >,
): void {
  const { res, json } = ctx;
  if ("peerDelete" in result && result.peerDelete === true) {
    switch (result.kind) {
      case "not_found":
        json(res, HTTP_STATUS.NOT_FOUND, {
          error: "Task not found",
          code: "not_found",
          failedTaskId: result.taskId,
        });
        return;
      case "busy":
        json(res, HTTP_STATUS.CONFLICT, {
          error: result.message,
          code: "task_busy",
          failedTaskId: result.failedTaskId,
        });
        return;
      case "remote_delete_failed":
      case "state_changed":
        json(res, HTTP_STATUS.CONFLICT, {
          error: result.message,
          code: result.code,
          failedTaskId: result.failedTaskId,
        });
        return;
    }
  }

  switch (result.kind) {
    case "not_found":
      json(res, HTTP_STATUS.NOT_FOUND, { error: "Task not found" });
      return;
    case "manager_unavailable":
      json(res, HTTP_STATUS.SERVICE_UNAVAILABLE, {
        error: "Task manager not available",
      });
      return;
    case "busy":
      json(res, HTTP_STATUS.CONFLICT, { error: result.message });
      return;
    case "agent_unavailable":
      json(res, HTTP_STATUS.SERVICE_UNAVAILABLE, { error: result.message });
      return;
    case "remote_delete_failed": {
      const status =
        result.outcome === "unknown"
          ? HTTP_STATUS.BAD_GATEWAY
          : HTTP_STATUS.CONFLICT;
      json(res, status, {
        error: result.message,
        code: result.code,
        host: result.host,
        failedTaskId: result.failedTaskId,
        ...(result.remoteStatus !== undefined
          ? { remoteStatus: result.remoteStatus }
          : {}),
        outcome: result.outcome,
        deletedRemoteTasks: result.deletedRemoteTasks,
      });
      return;
    }
    case "state_changed":
      json(res, HTTP_STATUS.CONFLICT, {
        error: result.message,
        code: result.code,
        failedTaskId: result.failedTaskId,
        deletedRemoteTasks: result.deletedRemoteTasks,
      });
      return;
    case "invalid":
      json(res, HTTP_STATUS.BAD_REQUEST, { error: result.message });
      return;
  }
}

export async function handleDeleteTaskRoute(
  ctx: DeleteTaskRouteContext,
): Promise<void> {
  const { res, taskId, principal, clientOpId, taskOps, json } = ctx;
  const result = await taskOps.delete(
    { kind: "user", tokenName: principal?.name },
    {
      taskId,
      clientOpId,
    },
  );

  if (result.kind === "root_replaced") {
    json(res, HTTP_STATUS.OK, {
      taskId: result.taskId,
      parentId: null,
      replacedBy: result.replacedBy,
      ...(clientOpId ? { clientOpId } : {}),
    });
    return;
  }
  if (result.kind === "deleted") {
    json(res, HTTP_STATUS.OK, {
      taskId: result.taskId,
      parentId: result.parentId,
      ...(clientOpId ? { clientOpId } : {}),
    });
    return;
  }
  respondDeleteError(ctx, result);
}
