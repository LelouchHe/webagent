import { HTTP_STATUS } from "../http-status.ts";
import type { SseClient, SseSource } from "../sse-manager.ts";
import type { AgentEvent } from "../types.ts";
import {
  json,
  principalByRequest,
  toUserCaller,
  type RouteContext,
  type RouteDispatchResult,
} from "./shared.ts";

function parseStreamSource(params: URLSearchParams): SseSource | null {
  const sources = params.getAll("source");
  if (sources.length !== 1) return null;
  const source = sources[0];
  if (source === "tasks" || source === "linked-tasks" || source === "link") {
    return source;
  }
  return null;
}

function parseLinkAfter(params: URLSearchParams): number | null {
  const values = params.getAll("after");
  if (values.length === 0) return 0;
  if (values.length > 1) return null;
  const raw = values[0];
  if (!/^\d+$/.test(raw)) return null;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function handleEventsStream(ctx: RouteContext): void {
  const { req, res, requestParams, deps } = ctx;
  const { sseManager } = deps;

  const source = parseStreamSource(requestParams);
  if (!source) {
    json(res, HTTP_STATUS.BAD_REQUEST, {
      error: "source must be a single value: tasks, linked-tasks, or link",
    });
    return;
  }

  let after = 0;
  if (source === "link") {
    const parsedAfter = parseLinkAfter(requestParams);
    if (parsedAfter === null) {
      json(res, HTTP_STATUS.BAD_REQUEST, {
        error: "after must be a single non-negative integer",
      });
      return;
    }
    after = parsedAfter;
  } else if (requestParams.getAll("after").length > 0) {
    json(res, HTTP_STATUS.BAD_REQUEST, {
      error: "after is only valid for source=link",
    });
    return;
  }

  const principal = principalByRequest.get(req);
  if ((deps.authStore || source !== "tasks") && !principal) {
    json(res, HTTP_STATUS.UNAUTHORIZED, { error: "Unauthorized" });
    return;
  }
  if (source === "link" && !deps.linkSyncOwner) {
    json(res, HTTP_STATUS.SERVICE_UNAVAILABLE, {
      error: "Link sync is not configured",
    });
    return;
  }

  const clientId = sseManager.generateClientId();

  res.writeHead(HTTP_STATUS.OK, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });

  if (source === "link") {
    const linkState: { closed: boolean; unsubscribe: (() => void) | null } = {
      closed: false,
      unsubscribe: null,
    };
    const stopWatch = (): void => {
      linkState.closed = true;
      const fn = linkState.unsubscribe;
      linkState.unsubscribe = null;
      fn?.();
    };
    const client: SseClient = {
      id: clientId,
      res,
      source: "link",
      tokenName: principal!.name,
      tokenHash: principal!.hash,
      onClose: stopWatch,
    };
    sseManager.add(client);
    try {
      res.write("event: connected\ndata: {}\n\n");
    } catch {
      sseManager.remove(clientId, "write-failed");
      return;
    }
    const unsub = deps.linkSyncOwner!.watch(principal!.name, after, {
      entry: (frame) => {
        if (res.writableEnded) throw new Error("link_watch_closed");
        res.write(
          `event: entry\nid: ${frame.pos}\ndata: ${JSON.stringify(frame)}\n\n`,
        );
      },
      closed: () => {
        try {
          res.end();
        } catch {
          /* already torn down */
        }
        sseManager.remove(clientId, "owner-closed");
      },
    });
    if (linkState.closed) {
      unsub();
    } else {
      linkState.unsubscribe = unsub;
    }
    return;
  }

  const client: SseClient = {
    id: clientId,
    res,
    source,
    tokenName: principal?.name,
    tokenHash: principal?.hash,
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

async function handleTaskEvents(
  ctx: RouteContext,
  rawTaskId: string,
): Promise<void> {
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
  const result = await deps.taskOps.getEvents(
    toUserCaller(principalByRequest.get(req)),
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

export function handleEventRoutes(ctx: RouteContext): RouteDispatchResult {
  const { req, res, url, path, requestParams, deps } = ctx;

  // GET /api/v1/tasks/:id/status
  const statusMatch = url.match(/^\/api\/v1\/tasks\/([^/]+)\/status\/?$/);
  if (statusMatch && req.method === "GET") {
    const taskId = decodeURIComponent(statusMatch[1]);
    return (async () => {
      const result = await deps.taskOps.getStatus(
        toUserCaller(principalByRequest.get(req)),
        { taskId },
      );
      if (result.kind === "not_found") {
        json(res, HTTP_STATUS.NOT_FOUND, { error: "Task not found" });
        return;
      }
      json(res, HTTP_STATUS.OK, result.data);
    })();
  }

  // GET /api/v1/tasks/:id/snapshot
  const snapshotMatch = path.match(/^\/api\/v1\/tasks\/([^/]+)\/snapshot\/?$/);
  if (snapshotMatch && req.method === "GET") {
    const caller = toUserCaller(principalByRequest.get(req));
    const taskId = decodeURIComponent(snapshotMatch[1]);
    const warm = requestParams.get("warm") === "1";
    return (async () => {
      const result = await deps.taskOps.getSnapshot(caller, { taskId, warm });
      switch (result.kind) {
        case "not_found":
          json(res, HTTP_STATUS.NOT_FOUND, { error: "Task not found" });
          return;
        case "manager_unavailable":
          json(res, HTTP_STATUS.SERVICE_UNAVAILABLE, {
            error: "Task manager not available",
          });
          return;
        case "ok":
          json(res, HTTP_STATUS.OK, result.data, req);
          return;
      }
    })();
  }

  // GET /api/v1/tasks/:id/events
  const eventsMatch = path.match(/^\/api\/v1\/tasks\/([^/]+)\/events$/);
  if (eventsMatch && req.method === "GET") {
    return handleTaskEvents(ctx, eventsMatch[1]);
  }

  // GET /api/v1/events/stream — unified SSE stream (tasks | linked-tasks | link)
  if (path === "/api/v1/events/stream" && req.method === "GET") {
    handleEventsStream(ctx);
    return true;
  }

  return false;
}
