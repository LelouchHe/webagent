import type { IncomingMessage, ServerResponse } from "node:http";
import {
  authenticate,
  isHostScopeAllowedPath,
  isWhitelistedPath,
} from "../auth-middleware.ts";
import { HTTP_STATUS } from "../http-status.ts";
import { handleAdminV1Routes, handleBetaRoutes } from "./admin.ts";
import { handleAttachmentRoutes } from "./attachments.ts";
import { handleEventRoutes } from "./events.ts";
import { handleFileRoutes } from "./files.ts";
import { handleInboxRoutes } from "./inbox.ts";
import {
  createOpsAdapter,
  enforceTokensAdminWriteGate,
  getBufferedRequestBody,
} from "./ops-adapter.ts";
import {
  getPrincipal,
  json,
  principalByRequest,
  readBodyRaw,
  type RequestHandler,
  type RequestHandlerDeps,
  type RouteContext,
} from "./shared.ts";
import { CSP_POLICY, handleStaticFile, HTML_ENTRYPOINTS } from "./static.ts";
import { handleTaskWriteRoutes } from "./task-writes.ts";
import { handleTaskRoutes } from "./tasks.ts";

export { CSP_POLICY, HTML_ENTRYPOINTS };
export { getPrincipal, type RequestHandler, type RequestHandlerDeps };
export {
  handleDeleteTaskRoute,
  type DeleteTaskRouteContext,
} from "./task-lifecycle.ts";
export {
  AGENT_PROBE_PATH_RE,
  ATTACHMENT_UPLOAD_ROUTE_RE,
  COLLABORATION_MESSAGE_ROUTE_RE,
  createOpsAdapter,
  enforceTokensAdminWriteGate,
  getBufferedRequestBody,
  getValidatedClientOpId,
  isOpsClaimedRequest,
  isTokensAdminWriteRoute,
  OPS_WRITE_METHODS,
  parseClientOpIdHeader,
  TOKEN_DELETE_ROUTE_RE,
  type ActiveOpKeySet,
  type OpsAdapter,
  type OpsAdapterDeps,
} from "./ops-adapter.ts";

export function createRequestHandler(deps: RequestHandlerDeps): RequestHandler {
  const opsAdapter = createOpsAdapter({
    ops: deps.ops,
    getPrincipal,
    clock: deps.opsClock,
  });

  const readBody = (req: IncomingMessage): Promise<string> => {
    const buffered = getBufferedRequestBody(req);
    if (buffered !== undefined) {
      return Promise.resolve(buffered.toString("utf-8"));
    }
    deps.onRequestBodyReadStart?.(req.url ?? "/");
    return readBodyRaw(req);
  };

  const dispatchRoutes = async (
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> => {
    const url = req.url ?? "/";
    const queryStart = url.indexOf("?");
    const path = queryStart === -1 ? url : url.slice(0, queryStart);
    const requestParams = new URLSearchParams(
      queryStart === -1 ? "" : url.slice(queryStart + 1),
    );
    const ctx: RouteContext = {
      req,
      res,
      url,
      path,
      requestParams,
      deps,
      readBody,
    };

    if (deps.shareHandler && (await deps.shareHandler(req, res, readBody))) {
      return;
    }

    if (await handleFileRoutes(req, res, { secret: deps.attachmentSecret })) {
      return;
    }

    if (url === "/api/v1" || url.startsWith("/api/v1/")) {
      res.setHeader("Content-Type", "application/json");
      const matched =
        handleAdminV1Routes(ctx) ||
        handleEventRoutes(ctx) ||
        handleTaskWriteRoutes(ctx) ||
        handleTaskRoutes(ctx) ||
        handleAttachmentRoutes(ctx) ||
        handleInboxRoutes(ctx);
      if (matched) {
        if (matched !== true) await matched;
        return;
      }
      json(res, HTTP_STATUS.NOT_FOUND, { error: "Not found" });
      return;
    }

    if (url.startsWith("/api/beta/")) {
      await handleBetaRoutes(ctx);
      return;
    }

    await handleStaticFile(res, url, deps.publicDir);
  };

  const handler = async (
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> => {
    const url = req.url ?? "/";
    const queryStart = url.indexOf("?");
    const path = queryStart === -1 ? url : url.slice(0, queryStart);
    const method = (req.method ?? "GET").toUpperCase();

    if (deps.mcpEndpoint && (await deps.mcpEndpoint(req, res))) return;

    if (deps.authStore && path.startsWith("/api/")) {
      if (!isWhitelistedPath(method, path)) {
        const result = authenticate(req.headers, deps.authStore);
        if (!result.ok) {
          res.writeHead(HTTP_STATUS.UNAUTHORIZED, {
            "Content-Type": "application/json",
            "WWW-Authenticate": "Bearer",
          });
          res.end(
            JSON.stringify({ error: "Unauthorized", reason: result.reason }),
          );
          return;
        }
        principalByRequest.set(req, result.principal);
        if (
          result.principal.scope === "host" &&
          !isHostScopeAllowedPath(method, path)
        ) {
          res.writeHead(HTTP_STATUS.FORBIDDEN, {
            "Content-Type": "application/json",
          });
          res.end(JSON.stringify({ error: "Forbidden", reason: "host_scope" }));
          return;
        }
      }
    }

    if (
      enforceTokensAdminWriteGate(
        req,
        res,
        Boolean(deps.authStore),
        principalByRequest.get(req),
      )
    ) {
      return;
    }

    await opsAdapter.handle(req, res, dispatchRoutes);
  };

  return Object.assign(handler, { activeOpKeys: opsAdapter.activeKeys });
}
