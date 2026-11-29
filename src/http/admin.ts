import {
  AgentNotFoundError,
  AgentProbeFailedError,
  AgentProbeTimeoutError,
  AgentStartFailedError,
} from "../api/index.ts";
import {
  CreateTokenRequestSchema,
  OPENAPI_DOCUMENT_JSON,
  PushRegisterClientRequestSchema,
  PushSubscribeRequestSchema,
  PushUnsubscribeRequestSchema,
  ReloadAgentRequestSchema,
  VisibilityRequestSchema,
} from "../contracts/index.ts";
import { HTTP_STATUS } from "../http-status.ts";
import { isoFromMillis, isoFromMillisOrNull } from "../shared/time.ts";
import { errorMessage } from "../types.ts";
import { TOKEN_DELETE_ROUTE_RE } from "./ops-adapter.ts";
import {
  json,
  principalByRequest,
  type RouteContext,
  type RouteDispatchResult,
} from "./shared.ts";

function handleLinkOutbox(ctx: RouteContext): void {
  const { req, res, requestParams, deps } = ctx;
  const principal = principalByRequest.get(req);
  if (principal?.scope !== "host") {
    json(res, HTTP_STATUS.FORBIDDEN, { error: "Forbidden" });
    return;
  }
  if (!deps.linkSyncOwner) {
    json(res, HTTP_STATUS.SERVICE_UNAVAILABLE, {
      error: "Link sync is not configured",
    });
    return;
  }
  const afterParam = requestParams.get("after");
  const limitParam = requestParams.get("limit");
  const after = afterParam === null ? 0 : Number(afterParam);
  const limit = limitParam === null ? 100 : Number(limitParam);
  if (
    !Number.isInteger(after) ||
    after < 0 ||
    !Number.isInteger(limit) ||
    limit < 1
  ) {
    json(res, HTTP_STATUS.BAD_REQUEST, {
      error: "after must be >= 0 and limit must be >= 1",
    });
    return;
  }
  json(res, HTTP_STATUS.OK, {
    entries: deps.linkSyncOwner.read(principal.name, after, limit),
  });
}

function handleLinkWatch(ctx: RouteContext): void {
  const { req, res, requestParams, deps } = ctx;
  const principal = principalByRequest.get(req);
  if (principal?.scope !== "host") {
    json(res, HTTP_STATUS.FORBIDDEN, { error: "Forbidden" });
    return;
  }
  if (!deps.linkSyncOwner) {
    json(res, HTTP_STATUS.SERVICE_UNAVAILABLE, {
      error: "Link sync is not configured",
    });
    return;
  }
  const afterParam = requestParams.get("after");
  const after = afterParam === null ? 0 : Number(afterParam);
  if (!Number.isInteger(after) || after < 0) {
    json(res, HTTP_STATUS.BAD_REQUEST, { error: "after must be >= 0" });
    return;
  }
  res.writeHead(HTTP_STATUS.OK, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });
  res.write("event: connected\ndata: {}\n\n");
  let unsubscribe = () => {};
  unsubscribe = deps.linkSyncOwner.watch(principal.name, after, {
    entry: (frame) => {
      if (res.writableEnded) throw new Error("link_watch_closed");
      res.write(
        `event: entry\nid: ${frame.pos}\ndata: ${JSON.stringify(frame)}\n\n`,
      );
    },
    heartbeat: () => {
      if (res.writableEnded) {
        unsubscribe();
        return;
      }
      if (deps.authStore && !deps.authStore.hasTokenHash(principal.hash)) {
        unsubscribe();
        try {
          res.end();
        } catch {
          /* already torn down */
        }
        return;
      }
      try {
        res.write("event: heartbeat\ndata: {}\n\n");
      } catch {
        unsubscribe();
      }
    },
    closed: () => {
      try {
        res.end();
      } catch {
        /* already torn down */
      }
    },
  });
  res.on("close", () => {
    unsubscribe();
  });
}

async function handleLinkEntries(ctx: RouteContext): Promise<void> {
  const { req, res, deps, readBody } = ctx;
  const principal = principalByRequest.get(req);
  if (principal?.scope !== "host") {
    json(res, HTTP_STATUS.FORBIDDEN, { error: "Forbidden" });
    return;
  }
  if (!deps.linkSyncOwner) {
    json(res, HTTP_STATUS.SERVICE_UNAVAILABLE, {
      error: "Link sync is not configured",
    });
    return;
  }
  let body: unknown;
  try {
    body = JSON.parse(await readBody(req)) as unknown;
  } catch {
    json(res, HTTP_STATUS.BAD_REQUEST, { error: "Invalid JSON" });
    return;
  }
  const result = deps.linkSyncOwner.push(principal.name, body);
  json(res, result.status, result.body, req);
}

function handleTokensList(ctx: RouteContext): void {
  const { req, res, deps } = ctx;
  const principal = principalByRequest.get(req);
  if (!deps.authStore || !principal) {
    json(res, HTTP_STATUS.UNAUTHORIZED, { error: "Unauthorized" });
    return;
  }
  const all = deps.authStore.list();
  const visible =
    principal.scope === "admin"
      ? all
      : all.filter((t) => t.name === principal.name);
  const list = visible.map((t) => ({
    name: t.name,
    scope: t.scope,
    createdAt: isoFromMillis(t.createdAt),
    lastUsedAt: isoFromMillisOrNull(t.lastUsedAt),
    isSelf: t.name === principal.name,
  }));
  json(res, HTTP_STATUS.OK, list);
}

async function handleTokensCreate(ctx: RouteContext): Promise<void> {
  const { req, res, deps, readBody } = ctx;
  if (!deps.authStore) return;
  let raw: unknown;
  try {
    raw = JSON.parse(await readBody(req)) as unknown;
  } catch {
    json(res, HTTP_STATUS.BAD_REQUEST, { error: "Invalid JSON" });
    return;
  }
  const parsed = CreateTokenRequestSchema.safeParse(raw);
  if (!parsed.success) {
    const field = parsed.error.issues[0]?.path[0];
    json(res, HTTP_STATUS.BAD_REQUEST, {
      error:
        field === "scope"
          ? "scope must be 'api' or 'host'"
          : "Invalid token request body",
    });
    return;
  }
  const { name, scope } = parsed.data;
  try {
    const created = await deps.authStore.addToken(name, scope);
    json(res, HTTP_STATUS.CREATED, {
      token: created.token,
      name: created.record.name,
      scope: created.record.scope,
    });
  } catch (err: unknown) {
    const msg = errorMessage(err);
    if (/already exists|duplicate/i.test(msg)) {
      json(res, HTTP_STATUS.CONFLICT, { error: msg });
    } else {
      json(res, HTTP_STATUS.BAD_REQUEST, { error: msg });
    }
  }
}

async function handleTokensDelete(
  ctx: RouteContext,
  rawName: string,
): Promise<void> {
  const { req, res, deps } = ctx;
  const principal = principalByRequest.get(req);
  if (!deps.authStore || !principal) return;
  const name = decodeURIComponent(rawName);
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(name)) {
    json(res, HTTP_STATUS.BAD_REQUEST, { error: "Invalid token name" });
    return;
  }
  if (name === principal.name) {
    json(res, HTTP_STATUS.BAD_REQUEST, {
      error: "Cannot revoke the token you are using",
    });
    return;
  }
  try {
    const ok = await deps.authStore.revokeToken(name);
    if (!ok) {
      json(res, HTTP_STATUS.NOT_FOUND, { error: "Token not found" });
      return;
    }
    res.writeHead(HTTP_STATUS.NO_CONTENT);
    res.end();
  } catch (err: unknown) {
    json(res, HTTP_STATUS.BAD_REQUEST, { error: errorMessage(err) });
  }
}

function handleAgentGet(ctx: RouteContext, rawAgentId: string): void {
  const { res, deps } = ctx;
  const agentId = decodeURIComponent(rawAgentId);
  try {
    json(res, HTTP_STATUS.OK, deps.system.getAgent(agentId));
  } catch (err: unknown) {
    if (err instanceof AgentNotFoundError) {
      json(res, HTTP_STATUS.NOT_FOUND, {
        error: err.message,
        code: err.code,
      });
      return;
    }
    json(res, HTTP_STATUS.INTERNAL_SERVER_ERROR, { error: errorMessage(err) });
  }
}

async function handleAgentProbe(
  ctx: RouteContext,
  rawAgentId: string,
): Promise<void> {
  const { res, deps } = ctx;
  const agentId = decodeURIComponent(rawAgentId);
  try {
    const result = await deps.system.probeAgent(agentId);
    json(res, HTTP_STATUS.OK, result);
  } catch (err: unknown) {
    if (err instanceof AgentNotFoundError) {
      json(res, HTTP_STATUS.NOT_FOUND, {
        error: err.message,
        code: err.code,
      });
      return;
    }
    if (err instanceof AgentStartFailedError) {
      json(res, HTTP_STATUS.SERVICE_UNAVAILABLE, {
        error: err.message,
        code: err.code,
      });
      return;
    }
    if (err instanceof AgentProbeTimeoutError) {
      json(res, HTTP_STATUS.GATEWAY_TIMEOUT, {
        error: err.message,
        code: err.code,
      });
      return;
    }
    if (err instanceof AgentProbeFailedError) {
      json(res, HTTP_STATUS.BAD_GATEWAY, {
        error: err.message,
        code: err.code,
      });
      return;
    }
    json(res, HTTP_STATUS.INTERNAL_SERVER_ERROR, { error: errorMessage(err) });
  }
}

async function handleAgentsReload(ctx: RouteContext): Promise<void> {
  const { req, res, deps, readBody } = ctx;
  const result = await deps.system.reloadAgent(async () => {
    let raw: string;
    try {
      raw = await readBody(req);
    } catch {
      return { kind: "invalid_json" };
    }
    if (!raw) return { kind: "ok" };
    let rawParsed: unknown;
    try {
      rawParsed = JSON.parse(raw) as unknown;
    } catch {
      return { kind: "invalid_json" };
    }
    const validated = ReloadAgentRequestSchema.safeParse(rawParsed);
    if (!validated.success) {
      return { kind: "invalid_input", message: "Invalid taskId" };
    }
    return { kind: "ok", taskId: validated.data.taskId };
  });
  switch (result.kind) {
    case "ok":
      json(res, HTTP_STATUS.OK, { ok: true });
      return;
    case "manager_unavailable":
      json(res, HTTP_STATUS.SERVICE_UNAVAILABLE, {
        error: "Task manager not available",
      });
      return;
    case "invalid_input":
      json(res, HTTP_STATUS.BAD_REQUEST, { error: result.message });
      return;
    case "no_binding":
      json(res, HTTP_STATUS.CONFLICT, {
        error: "Task has no agent to reload",
      });
      return;
    case "not_found":
      json(res, HTTP_STATUS.NOT_FOUND, { error: result.message });
      return;
    case "agent_not_ready":
      json(res, HTTP_STATUS.SERVICE_UNAVAILABLE, {
        error: "Agent not ready yet",
      });
      return;
    case "already_reloading":
      json(res, HTTP_STATUS.CONFLICT, { error: result.message });
      return;
    case "failed":
      json(res, HTTP_STATUS.INTERNAL_SERVER_ERROR, {
        error: result.message,
      });
      return;
  }
}

function handleAdminBasicRoutes(ctx: RouteContext): boolean {
  const { req, res, url, deps } = ctx;

  // GET /api/v1 — discovery endpoint
  if (url === "/api/v1" && req.method === "GET") {
    json(res, HTTP_STATUS.OK, {
      version: "v1",
      endpoints: {
        tasks: "/api/v1/tasks",
        agents: "/api/v1/agents",
        paths: "/api/v1/recent-paths",
        files: "/api/v1/files",
        config: "/api/v1/config",
        eventsStream: "/api/v1/events/stream",
        push: "/api/beta/push",
        clients: "/api/v1/clients",
        hosts: "/api/v1/hosts",
        openapi: "/api/v1/openapi.json",
      },
    });
    return true;
  }

  // GET /api/v1/openapi.json
  if (url === "/api/v1/openapi.json" && req.method === "GET") {
    res.writeHead(HTTP_STATUS.OK, {
      "Content-Type": "application/json",
    });
    res.end(OPENAPI_DOCUMENT_JSON);
    return true;
  }

  // GET /api/v1/agents
  if (url === "/api/v1/agents" && req.method === "GET") {
    json(res, HTTP_STATUS.OK, deps.system.listAgents());
    return true;
  }

  // GET /api/v1/hosts
  if (url === "/api/v1/hosts" && req.method === "GET") {
    json(res, HTTP_STATUS.OK, deps.system.listHosts());
    return true;
  }

  // GET /api/v1/config
  if (url === "/api/v1/config" && req.method === "GET") {
    json(res, HTTP_STATUS.OK, deps.system.getConfig());
    return true;
  }

  // GET /api/v1/recent-paths
  if (url.startsWith("/api/v1/recent-paths") && req.method === "GET") {
    const params = new URLSearchParams(url.split("?")[1] ?? "");
    const limitParam = params.get("limit");
    const limit =
      limitParam != null ? Math.max(0, parseInt(limitParam, 10)) : 0;
    json(res, HTTP_STATUS.OK, deps.system.recentPaths(limit));
    return true;
  }

  // GET /api/v1/version
  if (url === "/api/v1/version" && req.method === "GET") {
    json(res, HTTP_STATUS.OK, deps.system.getVersion());
    return true;
  }

  // GET /api/v1/auth/verify
  if (url === "/api/v1/auth/verify" && req.method === "GET") {
    const principal = principalByRequest.get(req);
    if (!principal) {
      json(res, HTTP_STATUS.UNAUTHORIZED, { error: "Unauthorized" });
      return true;
    }
    json(res, HTTP_STATUS.OK, {
      ok: true,
      name: principal.name,
      scope: principal.scope,
      hash: principal.hash,
    });
    return true;
  }

  return false;
}

function handleAgentRoutes(ctx: RouteContext): RouteDispatchResult {
  const { req, url, path } = ctx;
  // POST /api/v1/agents/reload
  if (url === "/api/v1/agents/reload" && req.method === "POST") {
    return handleAgentsReload(ctx);
  }

  // POST /api/v1/agents/:agentId/probe
  const agentProbeMatch = path.match(/^\/api\/v1\/agents\/([^/]+)\/probe$/);
  if (agentProbeMatch && req.method === "POST") {
    return handleAgentProbe(ctx, agentProbeMatch[1]);
  }

  // GET /api/v1/agents/:agentId
  const agentGetMatch = path.match(/^\/api\/v1\/agents\/([^/]+)$/);
  if (agentGetMatch && req.method === "GET") {
    handleAgentGet(ctx, agentGetMatch[1]);
    return true;
  }

  return false;
}

export function handleAdminV1Routes(ctx: RouteContext): RouteDispatchResult {
  if (handleAdminBasicRoutes(ctx)) return true;

  const { req, url, path } = ctx;

  // --- Host link transport routes ---
  if (path === "/api/v1/link/outbox" && req.method === "GET") {
    handleLinkOutbox(ctx);
    return true;
  }
  if (path === "/api/v1/link/watch" && req.method === "GET") {
    handleLinkWatch(ctx);
    return true;
  }
  if (path === "/api/v1/link/entries" && req.method === "POST") {
    return handleLinkEntries(ctx);
  }

  // --- Token management (admin scope) ---
  if (url === "/api/v1/tokens" && req.method === "GET") {
    handleTokensList(ctx);
    return true;
  }
  if (url === "/api/v1/tokens" && req.method === "POST") {
    return handleTokensCreate(ctx);
  }

  // DELETE /api/v1/tokens/:name — revoke
  const tokenDelMatch = url.match(TOKEN_DELETE_ROUTE_RE);
  if (tokenDelMatch && req.method === "DELETE") {
    return handleTokensDelete(ctx, tokenDelMatch[1]);
  }

  const agentResult = handleAgentRoutes(ctx);
  if (agentResult) return agentResult;

  // POST /api/v1/clients/:clientId/visibility
  const visMatch = url.match(/^\/api\/v1\/clients\/([^/]+)\/visibility$/);
  if (visMatch && req.method === "POST") {
    return handleVisibility(ctx, visMatch[1]);
  }

  return false;
}

async function handleVisibility(
  ctx: RouteContext,
  rawClientId: string,
): Promise<void> {
  const { req, res, deps, readBody } = ctx;
  const { sseManager } = deps;
  const clientId = decodeURIComponent(rawClientId);

  if (!sseManager.clients.has(clientId)) {
    json(res, HTTP_STATUS.NOT_FOUND, { error: "Client not found" });
    return;
  }

  const revHeader = req.headers["x-visibility-rev"];
  const rawRev = Array.isArray(revHeader) ? revHeader[0] : revHeader;
  const parsedRev =
    typeof rawRev === "string" && /^\d+$/.test(rawRev.trim())
      ? Number(rawRev)
      : NaN;
  if (!Number.isSafeInteger(parsedRev) || parsedRev < 1) {
    json(res, HTTP_STATUS.BAD_REQUEST, {
      error: "Missing or invalid X-Visibility-Rev header",
    });
    return;
  }
  const rev = parsedRev;

  let raw: unknown;
  try {
    raw = JSON.parse(await readBody(req)) as unknown;
  } catch {
    json(res, HTTP_STATUS.BAD_REQUEST, { error: "Invalid JSON" });
    return;
  }

  if (!sseManager.clients.has(clientId)) {
    json(res, HTTP_STATUS.NOT_FOUND, { error: "Client not found" });
    return;
  }

  const parsed = VisibilityRequestSchema.safeParse(raw);
  if (!parsed.success) {
    json(res, HTTP_STATUS.BAD_REQUEST, {
      error: "Missing or invalid 'taskIds' array",
    });
    return;
  }

  deps.visibility?.reportVisibility(clientId, parsed.data.taskIds, rev);
  json(res, HTTP_STATUS.OK, { ok: true });
}

async function handlePushSubscribe(ctx: RouteContext): Promise<void> {
  const { req, res, deps, readBody } = ctx;
  if (!deps.push) {
    json(res, HTTP_STATUS.NOT_FOUND, { error: "Push not configured" });
    return;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(await readBody(req)) as unknown;
  } catch {
    json(res, HTTP_STATUS.BAD_REQUEST, { error: "Invalid JSON" });
    return;
  }
  const parsed = PushSubscribeRequestSchema.safeParse(raw);
  if (!parsed.success) {
    json(res, HTTP_STATUS.BAD_REQUEST, {
      error: "Missing endpoint or keys (auth, p256dh)",
    });
    return;
  }
  deps.push.subscribe({
    endpoint: parsed.data.endpoint,
    auth: parsed.data.keys.auth,
    p256dh: parsed.data.keys.p256dh,
    clientId: parsed.data.clientId ?? undefined,
  });
  json(res, HTTP_STATUS.CREATED, { ok: true });
}

async function handlePushRegisterClient(ctx: RouteContext): Promise<void> {
  const { req, res, deps, readBody } = ctx;
  if (!deps.push) {
    json(res, HTTP_STATUS.NOT_FOUND, { error: "Push not configured" });
    return;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(await readBody(req)) as unknown;
  } catch {
    json(res, HTTP_STATUS.BAD_REQUEST, { error: "Invalid JSON" });
    return;
  }
  const parsed = PushRegisterClientRequestSchema.safeParse(raw);
  if (!parsed.success) {
    json(res, HTTP_STATUS.BAD_REQUEST, {
      error: "Missing clientId or endpoint",
    });
    return;
  }
  deps.push.registerClient(parsed.data.clientId, parsed.data.endpoint);
  json(res, HTTP_STATUS.OK, { ok: true });
}

async function handlePushUnsubscribe(ctx: RouteContext): Promise<void> {
  const { req, res, deps, readBody } = ctx;
  if (!deps.push) {
    json(res, HTTP_STATUS.NOT_FOUND, { error: "Push not configured" });
    return;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(await readBody(req)) as unknown;
  } catch {
    json(res, HTTP_STATUS.BAD_REQUEST, { error: "Invalid JSON" });
    return;
  }
  const parsed = PushUnsubscribeRequestSchema.safeParse(raw);
  if (!parsed.success) {
    json(res, HTTP_STATUS.BAD_REQUEST, {
      error: "Invalid unsubscribe request body",
    });
    return;
  }
  if (parsed.data.endpoint) {
    deps.push.unsubscribe(parsed.data.endpoint);
  }
  json(res, HTTP_STATUS.OK, { ok: true });
}

export async function handleBetaRoutes(ctx: RouteContext): Promise<void> {
  const { req, res, url, deps } = ctx;
  res.setHeader("Content-Type", "application/json");

  // --- Push notification routes ---
  if (url === "/api/beta/push/vapid-key" && req.method === "GET") {
    if (!deps.push) {
      json(res, HTTP_STATUS.NOT_FOUND, { error: "Push not configured" });
      return;
    }
    json(res, HTTP_STATUS.OK, { publicKey: deps.push.getPublicKey() });
    return;
  }

  if (url === "/api/beta/push/subscribe" && req.method === "POST") {
    await handlePushSubscribe(ctx);
    return;
  }

  if (url === "/api/beta/push/register-client" && req.method === "POST") {
    await handlePushRegisterClient(ctx);
    return;
  }

  if (url === "/api/beta/push/unsubscribe" && req.method === "POST") {
    await handlePushUnsubscribe(ctx);
    return;
  }

  json(res, HTTP_STATUS.NOT_FOUND, { error: "Not found" });
}
