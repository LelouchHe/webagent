import type { IncomingMessage, ServerResponse } from "node:http";
import type { TaskMutationService } from "../api/task-http.ts";
import type { TokenRecord } from "../auth-store.ts";
import { HTTP_STATUS } from "../http-status.ts";
import { parseClientOpIdHeader } from "./ops-adapter.ts";
import type { CollaborationDeliveryStatus } from "../shared/delivery-status.ts";

export interface CollaborationMessageRouteContext {
  req: IncomingMessage;
  res: ServerResponse;
  sourceTaskId: string;
  principal?: TokenRecord;
  taskMutations: Pick<TaskMutationService, "sendCollaborationMessage">;
  readBody: (req: IncomingMessage) => Promise<string>;
  json: (
    res: ServerResponse,
    status: number,
    data: unknown,
    req?: IncomingMessage,
  ) => void;
}

interface CollaborationMessageResponseBody {
  messageId: string;
  deliveryId: string;
  status: CollaborationDeliveryStatus;
  clientOpId?: string;
}

interface CollaborationMessageRequestBody {
  targetTaskId: string;
  body: string;
}

function parseCollaborationBody(body: string): CollaborationMessageRequestBody {
  const raw = JSON.parse(body) as unknown;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("invalid_collaboration_body");
  }
  const value = raw as {
    targetTaskId?: unknown;
    body?: unknown;
  };
  if (
    typeof value.targetTaskId !== "string" ||
    typeof value.body !== "string" ||
    !value.body.trim()
  ) {
    throw new Error("invalid_collaboration_body");
  }
  return {
    targetTaskId: value.targetTaskId,
    body: value.body,
  };
}

function buildAcceptedResponse(
  messageId: string,
  deliveryId: string,
  status: CollaborationDeliveryStatus,
  opId: string | null,
): CollaborationMessageResponseBody {
  return {
    messageId,
    deliveryId,
    status,
    ...(opId !== null ? { clientOpId: opId } : {}),
  };
}

export async function handleCollaborationMessageRoute(
  ctx: CollaborationMessageRouteContext,
): Promise<void> {
  const { req, res, sourceTaskId, principal, taskMutations, readBody, json } =
    ctx;

  if (principal?.scope === "host") {
    json(res, HTTP_STATUS.FORBIDDEN, { error: "Forbidden" });
    return;
  }

  const outcome = await taskMutations.sendCollaborationMessage({
    sourceTaskId,
    callerTokenName: principal?.name,
    readInput: async () => {
      const parsedOpId = parseClientOpIdHeader(req);
      if (parsedOpId.kind === "invalid") {
        return { kind: "invalid_op_id" };
      }
      const opId = parsedOpId.kind === "valid" ? parsedOpId.opId : null;
      let body: CollaborationMessageRequestBody;
      try {
        body = parseCollaborationBody(await readBody(req));
      } catch {
        return { kind: "invalid_body" };
      }
      return {
        kind: "ok",
        targetTaskId: body.targetTaskId,
        body: body.body,
        opId,
      };
    },
  });

  switch (outcome.kind) {
    case "manager_unavailable":
      json(res, HTTP_STATUS.SERVICE_UNAVAILABLE, {
        error: "Task manager not available",
      });
      return;
    case "invalid_op_id":
      json(res, HTTP_STATUS.BAD_REQUEST, {
        error: "Invalid X-Client-Op-Id header",
        code: "invalid_op_id",
      });
      return;
    case "invalid_body":
      json(res, HTTP_STATUS.BAD_REQUEST, {
        error: "targetTaskId and non-empty body are required",
      });
      return;
    case "source_not_found":
      json(res, HTTP_STATUS.NOT_FOUND, { error: "Source task not found" });
      return;
    case "conflict":
      json(res, HTTP_STATUS.CONFLICT, {
        error: "Client operation ID conflict",
      });
      return;
    case "target_not_found":
      json(res, HTTP_STATUS.NOT_FOUND, { error: "Target task not found" });
      return;
    case "same_task":
      json(res, HTTP_STATUS.BAD_REQUEST, {
        error: "Source and target task must differ",
      });
      return;
    case "live_task_not_found":
      json(res, HTTP_STATUS.NOT_FOUND, { error: outcome.message });
      return;
    case "failed":
      json(res, HTTP_STATUS.INTERNAL_SERVER_ERROR, { error: outcome.message });
      return;
    case "replayed":
      json(
        res,
        HTTP_STATUS.ACCEPTED,
        buildAcceptedResponse(
          outcome.messageId,
          outcome.deliveryId,
          outcome.status,
          outcome.opId,
        ),
        req,
      );
      return;
    case "created":
      json(
        res,
        HTTP_STATUS.ACCEPTED,
        buildAcceptedResponse(
          outcome.messageId,
          outcome.deliveryId,
          outcome.status,
          outcome.opId,
        ),
        req,
      );
      outcome.afterResponse();
      return;
  }
}
