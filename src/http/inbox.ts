import { HTTP_STATUS } from "../http-status.ts";
import { MessageIngressSchema } from "../types.ts";
import { json, type RouteContext } from "./shared.ts";

async function handleCreateMessage(ctx: RouteContext): Promise<void> {
  const { req, res, deps, readBody } = ctx;
  let raw: string;
  try {
    raw = await readBody(req);
  } catch {
    json(res, HTTP_STATUS.BAD_REQUEST, {
      error: "Failed to read body",
    });
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    json(res, HTTP_STATUS.BAD_REQUEST, { error: "Invalid JSON" });
    return;
  }
  const validation = MessageIngressSchema.safeParse(parsed);
  if (!validation.success) {
    json(res, HTTP_STATUS.BAD_REQUEST, {
      error: "Invalid body",
      issues: validation.error.issues,
    });
    return;
  }
  const result = deps.inbox.create(validation.data);
  if (result.kind === "task_not_found") {
    json(res, HTTP_STATUS.BAD_REQUEST, { error: "task_not_found" });
    return;
  }
  json(res, HTTP_STATUS.OK, {
    id: result.id,
    delivered: result.delivered,
  });
}

async function handleConsumeMessage(
  ctx: RouteContext,
  rawId: string,
): Promise<void> {
  const { req, res, deps, readBody } = ctx;
  const id = decodeURIComponent(rawId);
  let inheritFromTaskId: string | undefined;
  try {
    const rawBody = await readBody(req);
    if (rawBody) {
      const body = JSON.parse(rawBody) as Record<string, unknown>;
      if (
        body.inheritFromTaskId !== undefined &&
        typeof body.inheritFromTaskId !== "string"
      ) {
        json(res, HTTP_STATUS.BAD_REQUEST, {
          error: "inheritFromTaskId must be a string",
        });
        return;
      }
      inheritFromTaskId = body.inheritFromTaskId;
    }
  } catch {
    json(res, HTTP_STATUS.BAD_REQUEST, { error: "Invalid JSON" });
    return;
  }
  const result = await deps.inbox.consume(id, inheritFromTaskId);
  switch (result.kind) {
    case "ok":
      json(res, HTTP_STATUS.OK, {
        taskId: result.taskId,
        alreadyConsumed: result.alreadyConsumed,
      });
      return;
    case "not_found":
      json(res, HTTP_STATUS.NOT_FOUND, {
        error: "Message not found",
      });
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
    case "invalid_directory":
      json(res, HTTP_STATUS.BAD_REQUEST, { error: result.message });
      return;
    case "failed":
      json(res, HTTP_STATUS.INTERNAL_SERVER_ERROR, {
        error: result.message,
      });
      return;
  }
}

export async function handleInboxRoutes(ctx: RouteContext): Promise<boolean> {
  const { req, res, url, deps } = ctx;

  // --- Inbox messages ---
  if (url === "/api/v1/messages" && req.method === "POST") {
    await handleCreateMessage(ctx);
    return true;
  }

  if (url === "/api/v1/messages" && req.method === "GET") {
    json(res, HTTP_STATUS.OK, { messages: deps.inbox.list() });
    return true;
  }

  if (url.startsWith("/api/v1/messages/")) {
    const tail = url.slice("/api/v1/messages/".length);

    const consumeMatch = tail.match(/^([^/?]+)\/consume\/?$/);
    if (consumeMatch && req.method === "POST") {
      await handleConsumeMessage(ctx, consumeMatch[1]);
      return true;
    }

    const ackPost = tail.match(/^([^/?]+)\/ack\/?$/);
    const idOnly = tail.match(/^([^/?]+)\/?$/);
    const isAck =
      (ackPost !== null && req.method === "POST") ||
      (idOnly !== null && req.method === "DELETE");
    if (isAck) {
      const id = decodeURIComponent((ackPost ?? idOnly)![1]);
      const result =
        req.method === "DELETE" ? deps.inbox.delete(id) : deps.inbox.ack(id);
      if (result.kind === "not_found") {
        json(res, HTTP_STATUS.NOT_FOUND, { error: "Message not found" });
        return true;
      }
      json(res, HTTP_STATUS.OK, { ok: true });
      return true;
    }

    if (idOnly && req.method === "GET") {
      const id = decodeURIComponent(idOnly[1]);
      const row = deps.inbox.getById(id);
      if (!row) {
        json(res, HTTP_STATUS.NOT_FOUND, { error: "Message not found" });
        return true;
      }
      json(res, HTTP_STATUS.OK, row);
      return true;
    }
  }

  return false;
}
