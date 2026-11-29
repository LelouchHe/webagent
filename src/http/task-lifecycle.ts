import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import {
  MAX_HOST_CANCEL_SOURCE_LABEL_LENGTH,
  type TaskCancelOutcome,
} from "../api/tasks.ts";
import type {
  DeleteTaskResult,
  TaskMutationService,
} from "../api/task-http.ts";
import type { TokenRecord } from "../auth-store.ts";
import { HTTP_STATUS } from "../http-status.ts";

export function cancelHttpStatus(status: TaskCancelOutcome["status"]): number {
  return status === "cancelling" || status === "superseded"
    ? HTTP_STATUS.ACCEPTED
    : HTTP_STATUS.OK;
}

const HostCancelBodySchema = z.union([
  z.object({ kind: z.literal("user") }).strict(),
  z
    .object({
      kind: z.literal("agent"),
      reason: z.string().max(65_536),
      sourceLabel: z.string().min(1).max(MAX_HOST_CANCEL_SOURCE_LABEL_LENGTH),
    })
    .strict(),
]);

type ParsedHostCancelBody = z.infer<typeof HostCancelBodySchema>;

function parseHostCancelBody(raw: string): ParsedHostCancelBody | null {
  const trimmed = raw.trim();
  if (!trimmed) return { kind: "user" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed) as unknown;
  } catch {
    return null;
  }
  if (
    parsed !== null &&
    typeof parsed === "object" &&
    !Array.isArray(parsed) &&
    Object.keys(parsed).length === 0
  ) {
    return { kind: "user" };
  }
  const result = HostCancelBodySchema.safeParse(parsed);
  return result.success ? result.data : null;
}

export interface CancelTaskRouteContext {
  req: IncomingMessage;
  res: ServerResponse;
  taskId: string;
  principal?: TokenRecord;
  taskMutations: Pick<TaskMutationService, "cancel">;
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
  const { req, res, taskId, principal, taskMutations, readBody, json } = ctx;
  let result;
  if (principal?.scope === "host") {
    const rawBody = await readBody(req);
    const body = parseHostCancelBody(rawBody);
    if (!body) {
      json(res, HTTP_STATUS.BAD_REQUEST, {
        error: "Invalid cancel request body",
      });
      return;
    }
    result = await taskMutations.cancel({
      kind: "host",
      hostName: principal.name,
      taskId,
      actor: body,
    });
  } else {
    result = await taskMutations.cancel({
      kind: "user",
      taskId,
    });
  }

  switch (result.kind) {
    case "ok":
      json(res, cancelHttpStatus(result.status), {
        ok: true,
        status: result.status,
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
  }
}

export interface DeleteTaskRouteContext {
  req: IncomingMessage;
  res: ServerResponse;
  taskId: string;
  principal?: TokenRecord;
  clientOpId: string | null;
  taskMutations: Pick<TaskMutationService, "delete">;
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
  isHostScope: boolean,
): void {
  const { res, json } = ctx;
  if (isHostScope) {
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
      case "manager_unavailable":
      case "agent_unavailable":
      case "invalid":
        json(res, HTTP_STATUS.INTERNAL_SERVER_ERROR, {
          error: "Delete failed",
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
  const { res, taskId, principal, clientOpId, taskMutations, json } = ctx;
  const isHostScope = principal?.scope === "host";
  const result = await taskMutations.delete({
    caller: isHostScope
      ? { kind: "host", name: principal.name }
      : { kind: "user", tokenName: principal?.name },
    taskId,
    clientOpId,
  });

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
  respondDeleteError(ctx, result, isHostScope);
}
