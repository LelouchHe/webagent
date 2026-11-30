import { HTTP_STATUS } from "../http-status.ts";
import type { SseClient } from "../sse-manager.ts";
import type { AgentEvent } from "../types.ts";
import {
  json,
  principalByRequest,
  toHttpCaller,
  toUserCaller,
  type RouteContext,
} from "./shared.ts";

function handleSseTicket(ctx: RouteContext): void {
  const { req, res, deps } = ctx;
  const principal = principalByRequest.get(req);
  if (!principal) {
    json(res, HTTP_STATUS.UNAUTHORIZED, { error: "Unauthorized" });
    return;
  }
  if (principal.scope === "host") {
    json(res, HTTP_STATUS.FORBIDDEN, { error: "Forbidden" });
    return;
  }
  if (!deps.ticketStore) {
    json(res, HTTP_STATUS.NOT_IMPLEMENTED, {
      error: "SSE not available",
    });
    return;
  }
  const ticket = deps.ticketStore.mint({
    tokenName: principal.name,
    scope: principal.scope,
    hash: principal.hash,
  });
  json(res, HTTP_STATUS.OK, { ticket, expiresIn: 60 });
}

function handleEventsStream(ctx: RouteContext): void {
  const { res, url, deps } = ctx;
  const { sseManager } = deps;
  let tokenName: string | undefined;
  if (deps.authStore) {
    const ticket =
      new URLSearchParams(url.split("?")[1] ?? "").get("ticket") ?? "";
    const principal = deps.ticketStore?.consume(ticket);
    if (!principal) {
      json(res, HTTP_STATUS.UNAUTHORIZED, {
        error: "Invalid or expired ticket",
      });
      return;
    }
    if (principal.scope === "host") {
      json(res, HTTP_STATUS.FORBIDDEN, { error: "Forbidden" });
      return;
    }
    tokenName = principal.tokenName;
  }

  const clientId = sseManager.generateClientId();

  res.writeHead(HTTP_STATUS.OK, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });

  const client: SseClient = {
    id: clientId,
    res,
    tokenName,
  };
  sseManager.add(client);

  const pendingCount = deps.inbox.pendingCount();
  sseManager.sendEvent(client, {
    type: "connected",
    clientId,
    debugLevel: deps.debugLevel ?? "off",
    pendingCount,
  } as unknown as AgentEvent);
  sseManager.writeHeartbeat(client);
}

function handleTaskEvents(ctx: RouteContext, rawTaskId: string): void {
  const { req, res, requestParams, deps } = ctx;
  const taskId = decodeURIComponent(rawTaskId);
  const excludeThinking = requestParams.get("thinking") === "0";
  const afterRaw = requestParams.get("after");
  const afterSeq = afterRaw != null ? Number(afterRaw) : undefined;
  const beforeRaw = requestParams.get("before");
  const beforeSeq = beforeRaw != null ? Number(beforeRaw) : undefined;
  const upToRaw = requestParams.get("upTo");
  const upToSeq = upToRaw != null ? Number(upToRaw) : undefined;
  const textRaw = requestParams.get("text");
  const text = textRaw !== null && textRaw.length > 0 ? textRaw : undefined;
  const limitRaw = requestParams.get("limit");
  const limit =
    limitRaw != null
      ? Math.max(1, Math.min(10000, Number(limitRaw)))
      : undefined;
  const result = deps.taskOps.getEvents(
    toHttpCaller(principalByRequest.get(req)),
    {
      taskId,
      excludeThinking,
      afterSeq,
      beforeSeq,
      upToSeq,
      text,
      limit,
    },
  );
  if (result.kind === "not_found") {
    json(res, HTTP_STATUS.NOT_FOUND, { error: "Task not found" });
    return;
  }
  json(res, HTTP_STATUS.OK, result.data, req);
}

export function handleEventRoutes(ctx: RouteContext): boolean {
  const { req, res, url, path, requestParams, deps } = ctx;

  // POST /api/v1/sse-ticket
  if (url === "/api/v1/sse-ticket" && req.method === "POST") {
    handleSseTicket(ctx);
    return true;
  }

  // GET /api/v1/tasks/:id/status
  const statusMatch = url.match(/^\/api\/v1\/tasks\/([^/]+)\/status\/?$/);
  if (statusMatch && req.method === "GET") {
    const taskId = decodeURIComponent(statusMatch[1]);
    const result = deps.taskOps.getStatus(
      toHttpCaller(principalByRequest.get(req)),
      { taskId },
    );
    if (result.kind === "not_found") {
      json(res, HTTP_STATUS.NOT_FOUND, { error: "Task not found" });
      return true;
    }
    json(res, HTTP_STATUS.OK, result.data);
    return true;
  }

  // GET /api/v1/tasks/:id/snapshot
  const snapshotMatch = path.match(/^\/api\/v1\/tasks\/([^/]+)\/snapshot\/?$/);
  if (snapshotMatch && req.method === "GET") {
    const caller = toUserCaller(principalByRequest.get(req));
    if (!caller) {
      json(res, HTTP_STATUS.FORBIDDEN, { error: "Forbidden" });
      return true;
    }
    const taskId = decodeURIComponent(snapshotMatch[1]);
    const warm = requestParams.get("warm") === "1";
    const result = deps.taskOps.getSnapshot(caller, { taskId, warm });
    switch (result.kind) {
      case "not_found":
        json(res, HTTP_STATUS.NOT_FOUND, { error: "Task not found" });
        return true;
      case "manager_unavailable":
        json(res, HTTP_STATUS.SERVICE_UNAVAILABLE, {
          error: "Task manager not available",
        });
        return true;
      case "ok":
        json(res, HTTP_STATUS.OK, result.data, req);
        return true;
    }
  }

  // GET /api/v1/tasks/:id/events
  const eventsMatch = path.match(/^\/api\/v1\/tasks\/([^/]+)\/events$/);
  if (eventsMatch && req.method === "GET") {
    handleTaskEvents(ctx, eventsMatch[1]);
    return true;
  }

  // GET /api/v1/events/stream — global SSE stream
  if (url.startsWith("/api/v1/events/stream") && req.method === "GET") {
    handleEventsStream(ctx);
    return true;
  }

  return false;
}
