import type { IncomingMessage, ServerResponse } from "node:http";
import type { TaskOps } from "../api/index.ts";
import type { TokenRecord } from "../auth-store.ts";
import { HTTP_STATUS } from "../http-status.ts";
import { parseClientOpIdHeader } from "./ops-adapter.ts";
import {
  CollaborationMessageRequestSchema,
  type CollaborationDeliveryStatus,
  type CollaborationMessageRequest,
  type CollaborationMessageResponse,
} from "../contracts/index.ts";

export interface CollaborationMessageRouteContext {
  req: IncomingMessage;
  res: ServerResponse;
  sourceTaskId: string;
  principal?: TokenRecord;
  taskOps: Pick<TaskOps, "executionAvailable" | "sendCollaborationMessage">;
  readBody: (req: IncomingMessage) => Promise<string>;
  json: (
    res: ServerResponse,
    status: number,
    data: unknown,
    req?: IncomingMessage,
  ) => void;
}

function parseCollaborationBody(
  body: string,
): { ok: true; data: CollaborationMessageRequest } | { ok: false } {
  let raw: unknown;
  try {
    raw = JSON.parse(body) as unknown;
  } catch {
    return { ok: false };
  }
  const parsed = CollaborationMessageRequestSchema.safeParse(raw);
  if (!parsed.success || !parsed.data.body.trim()) {
    return { ok: false };
  }
  return { ok: true, data: parsed.data };
}

function buildAcceptedResponse(
  messageId: string,
  deliveryId: string,
  status: CollaborationDeliveryStatus,
  opId: string | null,
): CollaborationMessageResponse {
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
  const { req, res, sourceTaskId, principal, taskOps, readBody, json } = ctx;

  if (!taskOps.executionAvailable) {
    json(res, HTTP_STATUS.SERVICE_UNAVAILABLE, {
      error: "Task manager not available",
    });
    return;
  }

  const parsedOpId = parseClientOpIdHeader(req);
  if (parsedOpId.kind === "invalid") {
    json(res, HTTP_STATUS.BAD_REQUEST, {
      error: "Invalid X-Client-Op-Id header",
      code: "invalid_op_id",
    });
    return;
  }
  const opId = parsedOpId.kind === "valid" ? parsedOpId.opId : null;

  const rawBody = await readBody(req);
  const parsedBody = parseCollaborationBody(rawBody);
  if (!parsedBody.ok) {
    json(res, HTTP_STATUS.BAD_REQUEST, {
      error: "targetTaskId and non-empty body are required",
    });
    return;
  }
  const body = parsedBody.data;

  const responseState = { acceptedWritten: false };
  const outcome = await taskOps.sendCollaborationMessage(
    { kind: "user", tokenName: principal?.name },
    {
      sourceTaskId,
      targetTaskId: body.targetTaskId,
      body: body.body,
      opId,
      onAccepted: (accepted) => {
        responseState.acceptedWritten = true;
        json(
          res,
          HTTP_STATUS.ACCEPTED,
          buildAcceptedResponse(
            accepted.messageId,
            accepted.deliveryId,
            accepted.status,
            accepted.opId,
          ),
          req,
        );
      },
    },
  );

  switch (outcome.kind) {
    case "manager_unavailable":
      json(res, HTTP_STATUS.SERVICE_UNAVAILABLE, {
        error: "Task manager not available",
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
      if (!responseState.acceptedWritten) {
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
      }
      return;
    case "created":
      if (!responseState.acceptedWritten) {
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
      }
      outcome.afterResponse();
      return;
  }
}
