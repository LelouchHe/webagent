import { readFile, mkdir, rename, unlink, realpath } from "node:fs/promises";
import { join, extname } from "node:path";
import { gzipSync } from "node:zlib";
import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import busboy from "busboy";
import { z } from "zod";
import type {
  AttachmentMetaPort,
  LinkSyncOwnerPort,
  OpsPersistencePort,
  PushSubscriptionPort,
  ShareRouteHandler,
  VisibilityCoordinatorPort,
} from "../api/http-ports.ts";
import type { InboxService } from "../api/messages.ts";
import type { SystemService } from "../api/system.ts";
import type {
  HttpTaskCaller,
  TaskBashService,
  TaskCompactService,
  TaskMutationService,
  TaskPermissionService,
  TaskPromptService,
  TaskReadService,
} from "../api/task-http.ts";
import {
  isTaskCreateError,
  type TaskCreateError,
  type TaskOps,
} from "../api/tasks.ts";
import { signAttachmentUrl, verifyAttachmentSig } from "../auth.ts";
import {
  authenticate,
  isHostScopeAllowedPath,
  isWhitelistedPath,
} from "../auth-middleware.ts";
import type { AuthStore, TokenRecord } from "../auth-store.ts";
import {
  buildContentDisposition,
  classifyKind,
  isInlineMime,
  mimeToExt,
  normalizeDisplayName,
  sniffMime,
} from "../attachments.ts";
import type { Config } from "../config.ts";
import { handleFileRoutes } from "../files/routes.ts";
import { HTTP_STATUS } from "../http-status.ts";
import { readImageInfo } from "../image-info.ts";
import { isoFromMillis, isoFromMillisOrNull } from "../shared/time.ts";
import type { SseClient, SseManager } from "../sse-manager.ts";
import type { TicketStore } from "../sse-ticket.ts";
import {
  errorMessage,
  MessageIngressSchema,
  type AgentEvent,
} from "../types.ts";
import { handleCollaborationMessageRoute } from "./collaboration-messages-route.ts";
import {
  ATTACHMENT_UPLOAD_ROUTE_RE,
  COLLABORATION_MESSAGE_ROUTE_RE,
  createOpsAdapter,
  enforceTokensAdminWriteGate,
  getBufferedRequestBody,
  getValidatedClientOpId,
  isOpsClaimedRequest,
  TOKEN_DELETE_ROUTE_RE,
  type ActiveOpKeySet,
} from "./ops-adapter.ts";
import {
  handleCancelTaskRoute,
  handleDeleteTaskRoute,
} from "./task-lifecycle.ts";

const TaskCreateCoordinateSchema = z
  .object({ agentId: z.string().optional(), host: z.string().optional() })
  .passthrough();

const SAFE_ID = /^[a-zA-Z0-9_-]+$/;

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".wasm": "application/wasm",
};

/**
 * HTML entrypoints served by this app. Any new HTML page MUST be registered
 * here. Tests in `test/html-entrypoints.test.ts`, `test/csp.test.ts` and
 * `test/inline-assets.test.ts` rely on this list to enforce security
 * invariants (CSP header, no inline scripts/styles).
 */
export const HTML_ENTRYPOINTS = [
  { urlPath: "/", file: "index.html" },
  { urlPath: "/login", file: "login.html" },
  // Share viewer — served by share's own dispatcher at /s/:token
  // (see src/share/routes.ts → handleViewerHtml). The urlPath here is a
  // pseudo-path used only by the test invariants (CSP/inline checks); the
  // real route is /s/:token. Keep both views in sync if either changes.
  { urlPath: "/s", file: "share-viewer.html" },
] as const;

/**
 * Strict Content-Security-Policy for HTML responses.
 */
export const CSP_POLICY = [
  "default-src 'self'",
  "img-src 'self' data: blob:",
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join("; ");

export interface RequestHandlerDeps {
  taskOps?: TaskOps;
  taskPrompt: TaskPromptService;
  taskBash: TaskBashService;
  taskCompact: TaskCompactService;
  taskPermissions: TaskPermissionService;
  taskMutations: TaskMutationService;
  taskReads: TaskReadService;
  inbox: InboxService;
  system: SystemService;
  ops: OpsPersistencePort;
  attachments: AttachmentMetaPort;
  push?: PushSubscriptionPort;
  visibility?: VisibilityCoordinatorPort;
  linkSyncOwner?: LinkSyncOwnerPort;
  shareHandler?: ShareRouteHandler;
  sseManager: SseManager;
  publicDir: string;
  dataDir: string;
  limits: Pick<Config["limits"], "image_upload"> &
    Partial<Pick<Config["limits"], "file_upload">>;
  debugLevel?: string;
  authStore?: AuthStore;
  ticketStore?: TicketStore;
  onRequestBodyReadStart?: (url: string) => void;
  attachmentSecret: Buffer;
  mcpEndpoint?: (req: IncomingMessage, res: ServerResponse) => Promise<boolean>;
  opsClock?: () => number;
}

export type RequestHandler = ((
  req: IncomingMessage,
  res: ServerResponse,
) => Promise<void>) & {
  readonly activeOpKeys: ActiveOpKeySet;
};

/** Read the full request body as a string. */
function readBodyRaw(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      resolve(Buffer.concat(chunks).toString());
    });
    req.on("error", reject);
  });
}

async function parseJsonBody<T>(
  req: IncomingMessage,
  readBody: (req: IncomingMessage) => Promise<string>,
): Promise<{ ok: true; body: T } | { ok: false }> {
  try {
    return { ok: true, body: JSON.parse(await readBody(req)) as T };
  } catch {
    return { ok: false };
  }
}

/** Send a JSON response, gzip-compressed when the client supports it. */
function json(
  res: ServerResponse,
  status: number,
  data: unknown,
  req?: IncomingMessage,
): void {
  const body = JSON.stringify(data);
  if (
    req &&
    body.length > 1024 &&
    (req.headers["accept-encoding"] ?? "").includes("gzip")
  ) {
    const compressed = gzipSync(body);
    res.writeHead(status, {
      "Content-Type": "application/json",
      "Content-Encoding": "gzip",
      "Content-Length": compressed.length,
    });
    res.end(compressed);
  } else {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(body);
  }
}

const principalByRequest = new WeakMap<IncomingMessage, TokenRecord>();

export function getPrincipal(req: IncomingMessage): TokenRecord | undefined {
  return principalByRequest.get(req);
}

function toHttpCaller(
  principal: TokenRecord | undefined,
): HttpTaskCaller | undefined {
  if (!principal) return undefined;
  return principal.scope === "host"
    ? { kind: "host", name: principal.name }
    : { kind: "user", tokenName: principal.name };
}

async function handleAttachmentUpload(
  req: IncomingMessage,
  res: ServerResponse,
  taskId: string,
  deps: RequestHandlerDeps,
): Promise<void> {
  const { attachments, dataDir, limits } = deps;
  const fileUploadLimit = limits.file_upload ?? 52_428_800;
  if (!attachments.hasTask(taskId)) {
    json(res, HTTP_STATUS.NOT_FOUND, { error: "Task not found" });
    return;
  }
  const dir = join(dataDir, "tasks", taskId, "attachments");
  await mkdir(dir, { recursive: true });

  const uploadId = randomUUID();
  let tmpPath: string | null = null;
  let finalPath: string | null = null;
  let bytesWritten = 0;
  let fileMime = "";
  let fileExt = "bin";
  let displayName: string | null = null;
  let kind: "image" | "file" = "file";
  let limit = Math.max(limits.image_upload, fileUploadLimit);
  let limitExceeded = false;
  let sawFile = false;
  let aborted = false;
  let writeError: Error | null = null;
  let resolved = false;
  let writeDone: Promise<void> = Promise.resolve();

  const respond = (status: number, body: Record<string, unknown>): void => {
    if (resolved) return;
    resolved = true;
    json(res, status, body);
  };

  const cleanupTmp = async (): Promise<void> => {
    if (tmpPath) {
      await unlink(tmpPath).catch(() => {});
      tmpPath = null;
    }
  };

  return new Promise<void>((resolveOuter) => {
    const finish = async (
      status: number,
      body: Record<string, unknown>,
    ): Promise<void> => {
      respond(status, body);
      resolveOuter();
    };

    let bb: ReturnType<typeof busboy>;
    try {
      bb = busboy({
        headers: req.headers,
        defParamCharset: "utf8",
        limits: {
          files: 1,
          fields: 16,
          fieldNameSize: 100,
          fieldSize: 1024,
        },
      });
    } catch {
      void finish(HTTP_STATUS.BAD_REQUEST, { error: "Invalid multipart" });
      return;
    }

    bb.on("file", (fieldName, stream, info) => {
      if (sawFile) {
        stream.resume();
        return;
      }
      sawFile = true;
      if (fieldName !== "file") {
        stream.resume();
        void finish(HTTP_STATUS.BAD_REQUEST, {
          error: "Unexpected field name",
        });
        return;
      }
      fileMime = (info.mimeType || "application/octet-stream").toLowerCase();
      kind = classifyKind(fileMime);
      limit = kind === "image" ? limits.image_upload : fileUploadLimit;
      fileExt = mimeToExt(fileMime);
      displayName = info.filename ? normalizeDisplayName(info.filename) : null;
      displayName ??= kind === "image" ? "image" : "file";
      tmpPath = join(dir, `${uploadId}.${fileExt}.tmp`);
      finalPath = join(dir, `${uploadId}.${fileExt}`);
      const ws = createWriteStream(tmpPath);
      writeDone = new Promise<void>((resolveWs) => {
        ws.on("close", () => {
          resolveWs();
        });
      });
      stream.on("data", (chunk: Buffer) => {
        bytesWritten += chunk.length;
        if (bytesWritten > limit) {
          limitExceeded = true;
          stream.unpipe(ws);
          ws.destroy();
          stream.resume();
          req.unpipe(bb);
          req.resume();
        }
      });
      stream.on("error", (err: Error) => {
        writeError = err;
      });
      ws.on("error", (err: Error) => {
        writeError = err;
      });
      stream.pipe(ws);
    });

    bb.on("error", (err: unknown) => {
      writeError = err instanceof Error ? err : new Error(String(err));
    });

    req.on("aborted", () => {
      aborted = true;
    });

    bb.on("close", () => {
      void (async () => {
        try {
          await writeDone;
          if (aborted) {
            await cleanupTmp();
            await finish(HTTP_STATUS.BAD_REQUEST, { error: "Upload aborted" });
            return;
          }
          if (limitExceeded) {
            await cleanupTmp();
            await finish(HTTP_STATUS.PAYLOAD_TOO_LARGE, {
              error: "Upload too large",
            });
            return;
          }
          if (writeError) {
            await cleanupTmp();
            await finish(HTTP_STATUS.INTERNAL_SERVER_ERROR, {
              error: "Upload failed",
            });
            return;
          }
          if (!sawFile || !tmpPath || !finalPath || !displayName) {
            await cleanupTmp();
            await finish(HTTP_STATUS.BAD_REQUEST, {
              error: "Missing file part",
            });
            return;
          }
          const head = await readFile(tmpPath).catch(() => Buffer.alloc(0));
          const headSlice = head.subarray(0, 4096);
          const sniffed = await sniffMime(headSlice);
          if (sniffed !== fileMime) {
            fileMime = sniffed;
            kind = classifyKind(fileMime);
            const newExt = mimeToExt(fileMime);
            if (newExt !== fileExt) {
              fileExt = newExt;
              const newTmp = join(dir, `${uploadId}.${fileExt}.tmp`);
              if (newTmp !== tmpPath) {
                await rename(tmpPath, newTmp);
                tmpPath = newTmp;
              }
              finalPath = join(dir, `${uploadId}.${fileExt}`);
            }
          }
          const imageInfo = kind === "image" ? readImageInfo(head) : null;
          await rename(tmpPath, finalPath);
          const rp = await realpath(finalPath);
          const row = attachments.insertAttachment({
            id: uploadId,
            taskId,
            kind,
            name: displayName,
            mime: fileMime,
            size: bytesWritten,
            realpath: rp,
            width: imageInfo?.width ?? null,
            height: imageInfo?.height ?? null,
          });
          const fileName = `${row.id}.${fileExt}`;
          const basePath = `/api/v1/tasks/${taskId}/attachments/${fileName}`;
          const fileUrl = `${basePath}?${signAttachmentUrl(basePath, deps.attachmentSecret, 3600)}`;
          await finish(HTTP_STATUS.OK, {
            attachmentId: row.id,
            displayName: row.name,
            mimeType: row.mime,
            size: row.size,
            width: row.width,
            height: row.height,
            kind: row.kind,
            path: `tasks/${taskId}/attachments/${fileName}`,
            url: fileUrl,
          });
        } catch (err) {
          await cleanupTmp();
          await finish(HTTP_STATUS.INTERNAL_SERVER_ERROR, {
            error: errorMessage(err),
          });
        }
      })();
    });

    req.pipe(bb);
  });
}

function respondTypedCreateTaskError(
  res: ServerResponse,
  err: TaskCreateError,
): boolean {
  switch (err.kind) {
    case "input":
      json(res, HTTP_STATUS.BAD_REQUEST, {
        error: err.clientMessage,
        code: err.code,
      });
      return true;
    case "conflict":
      json(res, HTTP_STATUS.CONFLICT, { error: err.message });
      return true;
    case "deleted":
      json(res, HTTP_STATUS.NOT_FOUND, { error: err.message });
      return true;
    case "agent_not_configured":
      json(res, HTTP_STATUS.BAD_REQUEST, {
        error: `Agent ${err.agentId} is not configured`,
      });
      return true;
    case "agent_start":
      json(res, HTTP_STATUS.SERVICE_UNAVAILABLE, {
        error: err.unavailable
          ? `Agent ${err.agentId} is not available: ${err.reason}`
          : err.reason,
        agentId: err.agentId,
      });
      return true;
    case "host_not_configured":
      json(res, HTTP_STATUS.BAD_REQUEST, {
        error: `Host ${err.host} is not configured`,
      });
      return true;
    case "remote_config":
      json(res, HTTP_STATUS.BAD_REQUEST, {
        error: `Remote task creation does not support ${err.logicalId} overrides`,
      });
      return true;
    case "rejected":
      json(res, HTTP_STATUS.BAD_GATEWAY, {
        error: err.reason,
        host: err.host,
        remoteStatus: err.status,
        outcome: "rejected",
      });
      return true;
    case "not_sent":
      json(res, HTTP_STATUS.SERVICE_UNAVAILABLE, {
        error: `Remote task request was not sent: ${err.reason}`,
        host: err.host,
        outcome: "not_sent",
      });
      return true;
    case "unknown":
      json(res, HTTP_STATUS.BAD_GATEWAY, {
        error: "Remote task creation result is unknown",
        reason: err.reason,
        host: err.host,
        outcome: "unknown",
      });
      return true;
    case "partial_success":
      json(res, HTTP_STATUS.BAD_GATEWAY, {
        error:
          "Remote task was created, but the local link could not be registered",
        host: err.host,
        remoteTaskId: err.remoteTaskId,
        outcome: "partial_success",
      });
      return true;
    case "config":
      return false;
  }
}

function respondCreateTaskError(res: ServerResponse, err: unknown): void {
  if (isTaskCreateError(err) && respondTypedCreateTaskError(res, err)) {
    return;
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (msg === "parent_not_found") {
    json(res, HTTP_STATUS.BAD_REQUEST, { error: "Parent task not found" });
  } else if (
    err instanceof Error &&
    (err.name === "InvalidTaskDirectoryError" ||
      err.name === "RelativeTaskDirectoryError" ||
      err.name === "TaskNotFoundError")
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

export function createRequestHandler(deps: RequestHandlerDeps): RequestHandler {
  const { sseManager } = deps;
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

  const dispatchRoutes =
    // eslint-disable-next-line complexity -- thin route table; split into per-domain modules in PR 6.5-3b-2
    async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
      const url = req.url ?? "/";
      const queryStart = url.indexOf("?");
      const path = queryStart === -1 ? url : url.slice(0, queryStart);
      const requestParams = new URLSearchParams(
        queryStart === -1 ? "" : url.slice(queryStart + 1),
      );

      if (deps.shareHandler && (await deps.shareHandler(req, res, readBody))) {
        return;
      }

      if (await handleFileRoutes(req, res, { secret: deps.attachmentSecret })) {
        return;
      }

      // --- API routes ---
      if (url === "/api/v1" || url.startsWith("/api/v1/")) {
        res.setHeader("Content-Type", "application/json");

        // GET /api/v1 — discovery endpoint
        if (url === "/api/v1" && req.method === "GET") {
          json(res, HTTP_STATUS.OK, {
            version: "v1",
            endpoints: {
              tasks: "/api/v1/tasks",
              paths: "/api/v1/recent-paths",
              files: "/api/v1/files",
              config: "/api/v1/config",
              events_stream: "/api/v1/events/stream",
              push: "/api/beta/push",
              clients: "/api/beta/clients",
              hosts: "/api/v1/hosts",
            },
          });
          return;
        }

        // GET /api/v1/hosts
        if (url === "/api/v1/hosts" && req.method === "GET") {
          json(res, HTTP_STATUS.OK, deps.system.listHosts());
          return;
        }

        // GET /api/v1/tasks
        if (
          url.startsWith("/api/v1/tasks") &&
          !url.slice("/api/v1/tasks".length).match(/^\//) &&
          req.method === "GET"
        ) {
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
          const items = await deps.taskReads.listRestTasks({
            source,
            agentId: agentFilter,
            archived: archivedFilter,
          });
          res.end(JSON.stringify(items));
          return;
        }

        // GET /api/v1/config
        if (url === "/api/v1/config" && req.method === "GET") {
          json(res, HTTP_STATUS.OK, deps.system.getConfig());
          return;
        }

        // GET /api/v1/recent-paths
        if (url.startsWith("/api/v1/recent-paths") && req.method === "GET") {
          const params = new URLSearchParams(url.split("?")[1] ?? "");
          const limitParam = params.get("limit");
          const limit =
            limitParam != null ? Math.max(0, parseInt(limitParam, 10)) : 0;
          json(res, HTTP_STATUS.OK, deps.system.recentPaths(limit));
          return;
        }

        // GET /api/v1/version
        if (url === "/api/v1/version" && req.method === "GET") {
          json(res, HTTP_STATUS.OK, deps.system.getVersion());
          return;
        }

        // GET /api/v1/auth/verify
        if (url === "/api/v1/auth/verify" && req.method === "GET") {
          const principal = principalByRequest.get(req);
          if (!principal) {
            json(res, HTTP_STATUS.UNAUTHORIZED, { error: "Unauthorized" });
            return;
          }
          json(res, HTTP_STATUS.OK, {
            ok: true,
            name: principal.name,
            scope: principal.scope,
            hash: principal.hash,
          });
          return;
        }

        // POST /api/v1/sse-ticket
        if (url === "/api/v1/sse-ticket" && req.method === "POST") {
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
          return;
        }

        // --- Host link transport routes ---
        if (path === "/api/v1/link/outbox" && req.method === "GET") {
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
          return;
        }

        if (path === "/api/v1/link/watch" && req.method === "GET") {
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
              if (
                deps.authStore &&
                !deps.authStore.hasTokenHash(principal.hash)
              ) {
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
          return;
        }

        if (path === "/api/v1/link/entries" && req.method === "POST") {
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
          return;
        }

        // --- Token management (admin scope) ---
        if (url === "/api/v1/tokens" && req.method === "GET") {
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
          return;
        }

        if (url === "/api/v1/tokens" && req.method === "POST") {
          if (!deps.authStore) return;
          let body: { name?: unknown; scope?: unknown };
          try {
            body = JSON.parse(await readBody(req)) as {
              name?: unknown;
              scope?: unknown;
            };
          } catch {
            json(res, HTTP_STATUS.BAD_REQUEST, { error: "Invalid JSON" });
            return;
          }
          const name = typeof body.name === "string" ? body.name : "";
          const scope = body.scope === undefined ? "api" : body.scope;
          if (scope !== "api" && scope !== "host") {
            json(res, HTTP_STATUS.BAD_REQUEST, {
              error: "scope must be 'api' or 'host'",
            });
            return;
          }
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
          return;
        }

        // DELETE /api/v1/tokens/:name — revoke
        const tokenDelMatch = url.match(TOKEN_DELETE_ROUTE_RE);
        if (tokenDelMatch && req.method === "DELETE") {
          const principal = principalByRequest.get(req);
          if (!deps.authStore || !principal) return;
          const name = decodeURIComponent(tokenDelMatch[1]);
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
          return;
        }

        // POST /api/v1/bridge/reload
        if (url === "/api/v1/bridge/reload" && req.method === "POST") {
          const result = await deps.system.reloadAgent(async () => {
            let body: { taskId?: unknown } = {};
            try {
              const raw = await readBody(req);
              if (raw) body = JSON.parse(raw) as { taskId?: unknown };
            } catch {
              return { kind: "invalid_json" };
            }
            return { kind: "ok", taskId: body.taskId };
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

        // --- Permissions (task-scoped) ---
        // GET /api/v1/tasks/:id/permissions
        const permListMatch = url.match(
          /^\/api\/v1\/tasks\/([^/]+)\/permissions\/?(\?.*)?$/,
        );
        if (permListMatch && req.method === "GET") {
          const taskId = decodeURIComponent(permListMatch[1]);
          json(
            res,
            HTTP_STATUS.OK,
            deps.taskPermissions.listPermissions(taskId),
          );
          return;
        }

        // POST /api/v1/tasks/:id/permissions/:reqId
        const permActionMatch = url.match(
          /^\/api\/v1\/tasks\/([^/]+)\/permissions\/([^/?]+)\/?$/,
        );
        if (permActionMatch && req.method === "POST") {
          const taskId = decodeURIComponent(permActionMatch[1]);
          const requestId = decodeURIComponent(permActionMatch[2]);
          const result = await deps.taskPermissions.respondPermission(
            taskId,
            requestId,
            async () => {
              const parsed = await parseJsonBody<{
                optionId?: string;
                denied?: boolean;
              }>(req, readBody);
              if (!parsed.ok) return { kind: "invalid_json" };
              return {
                kind: "ok",
                optionId: parsed.body.optionId,
                denied: parsed.body.denied,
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

        // POST /api/v1/tasks/:id/cancel
        const cancelMatch = url.match(/^\/api\/v1\/tasks\/([^/]+)\/cancel\/?$/);
        if (cancelMatch && req.method === "POST") {
          await handleCancelTaskRoute({
            req,
            res,
            taskId: decodeURIComponent(cancelMatch[1]),
            principal: principalByRequest.get(req),
            taskMutations: deps.taskMutations,
            readBody,
            json,
          });
          return;
        }

        // GET /api/v1/tasks/:id/status
        const statusMatch = url.match(/^\/api\/v1\/tasks\/([^/]+)\/status\/?$/);
        if (statusMatch && req.method === "GET") {
          const taskId = decodeURIComponent(statusMatch[1]);
          const result = deps.taskReads.getStatus({
            caller: toHttpCaller(principalByRequest.get(req)),
            taskId,
          });
          if (result.kind === "not_found") {
            json(res, HTTP_STATUS.NOT_FOUND, { error: "Task not found" });
            return;
          }
          json(res, HTTP_STATUS.OK, result.data);
          return;
        }

        // GET /api/v1/tasks/:id/snapshot
        const snapshotMatch = path.match(
          /^\/api\/v1\/tasks\/([^/]+)\/snapshot\/?$/,
        );
        if (snapshotMatch && req.method === "GET") {
          const taskId = decodeURIComponent(snapshotMatch[1]);
          const warm = requestParams.get("warm") === "1";
          const result = deps.taskReads.getSnapshot({ taskId, warm });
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
        }

        // POST /api/v1/tasks/:sourceTaskId/messages
        const collaborationMessageMatch = url.match(
          COLLABORATION_MESSAGE_ROUTE_RE,
        );
        if (collaborationMessageMatch && req.method === "POST") {
          await handleCollaborationMessageRoute({
            req,
            res,
            sourceTaskId: decodeURIComponent(collaborationMessageMatch[1]),
            principal: principalByRequest.get(req),
            taskMutations: deps.taskMutations,
            readBody,
            json,
          });
          return;
        }

        // POST /api/v1/tasks/:id/prompt
        const promptMatch = url.match(
          /^\/api\/v1\/tasks\/([^/]+)\/prompt\/?(\?.*)?$/,
        );
        if (promptMatch && req.method === "POST") {
          const taskId = decodeURIComponent(promptMatch[1]);
          const opId = getValidatedClientOpId(req);
          const requestState = { aborted: false };
          const cancellation = isOpsClaimedRequest(req)
            ? undefined
            : {
                onReserved: (release: () => void) => {
                  const abortPromptSubmission = () => {
                    requestState.aborted = true;
                    release();
                  };
                  res.once("finish", release);
                  req.once("aborted", abortPromptSubmission);
                  res.once("close", () => {
                    if (!res.writableEnded) abortPromptSubmission();
                  });
                },
                isAborted: () => requestState.aborted,
              };

          await deps.taskPrompt.submitPrompt({
            taskId,
            opId,
            cancellation,
            readInput: async () => {
              try {
                const raw = await readBody(req);
                const body = JSON.parse(raw) as {
                  text?: string;
                  attachments?: unknown;
                };
                return { kind: "ok", body };
              } catch {
                return requestState.aborted
                  ? { kind: "aborted" }
                  : { kind: "invalid_json" };
              }
            },
            respond: (result) => {
              switch (result.kind) {
                case "accepted":
                  json(res, HTTP_STATUS.ACCEPTED, { status: "accepted" });
                  return;
                case "aborted":
                  return;
                case "not_found":
                  json(res, HTTP_STATUS.NOT_FOUND, { error: "Task not found" });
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
                case "busy":
                  json(res, HTTP_STATUS.CONFLICT, {
                    error: "Task is busy",
                    busyKind: result.busyKind,
                  });
                  return;
                case "resume_failed":
                  json(res, HTTP_STATUS.INTERNAL_SERVER_ERROR, {
                    error: result.message,
                  });
                  return;
                case "cancelled_before_start":
                  json(res, HTTP_STATUS.CONFLICT, {
                    error: "Prompt was cancelled before start",
                  });
                  return;
                case "invalid_input":
                  json(res, HTTP_STATUS.BAD_REQUEST, { error: result.message });
                  return;
                case "unknown_command":
                  json(res, HTTP_STATUS.UNPROCESSABLE_CONTENT, {
                    error: "Unknown command",
                    command: result.command,
                    prefix: result.prefix,
                  });
                  return;
              }
            },
          });
          return;
        }

        // POST /api/v1/tasks/:id/bash
        const bashMatch = url.match(/^\/api\/v1\/tasks\/([^/]+)\/bash\/?$/);
        if (bashMatch && req.method === "POST") {
          const taskId = decodeURIComponent(bashMatch[1]);
          const result = await deps.taskBash.startBash(taskId, async () => {
            const parsed = await parseJsonBody<{ command?: string }>(
              req,
              readBody,
            );
            return parsed.ok
              ? { kind: "ok", command: parsed.body.command }
              : { kind: "invalid_json" };
          });
          switch (result.kind) {
            case "accepted":
              json(res, HTTP_STATUS.ACCEPTED, { status: "accepted" });
              return;
            case "not_found":
              json(res, HTTP_STATUS.NOT_FOUND, { error: "Task not found" });
              return;
            case "manager_unavailable":
              json(res, HTTP_STATUS.SERVICE_UNAVAILABLE, {
                error: "Task manager not available",
              });
              return;
            case "already_running":
              json(res, HTTP_STATUS.CONFLICT, {
                error: "A bash command is already running in this task",
              });
              return;
            case "invalid_input":
              json(res, HTTP_STATUS.BAD_REQUEST, { error: result.message });
              return;
          }
        }

        // POST /api/v1/tasks/:id/bash/cancel
        const bashCancelMatch = url.match(
          /^\/api\/v1\/tasks\/([^/]+)\/bash\/cancel\/?$/,
        );
        if (bashCancelMatch && req.method === "POST") {
          const taskId = decodeURIComponent(bashCancelMatch[1]);
          const result = deps.taskBash.cancelBash(taskId);
          if (result.kind === "not_found") {
            json(res, HTTP_STATUS.NOT_FOUND, { error: "Task not found" });
            return;
          }
          json(res, HTTP_STATUS.OK, { ok: true });
          return;
        }

        // PUT /api/v1/tasks/:id/config/:configId
        const configPutMatch = url.match(
          /^\/api\/v1\/tasks\/([^/]+)\/config\/([^/]+)\/?$/,
        );
        if (configPutMatch && req.method === "PUT") {
          const taskId = decodeURIComponent(configPutMatch[1]);
          const configId = decodeURIComponent(configPutMatch[2]).replace(
            /-/g,
            "_",
          );
          const result = await deps.taskMutations.setConfig(
            taskId,
            configId,
            async () => {
              const parsed = await parseJsonBody<{ value?: string | boolean }>(
                req,
                readBody,
              );
              return parsed.ok
                ? { kind: "ok", value: parsed.body.value }
                : { kind: "invalid_json" };
            },
          );
          switch (result.kind) {
            case "ok":
              json(res, HTTP_STATUS.OK, {
                configOptions: result.configOptions,
              });
              return;
            case "not_found":
              json(res, HTTP_STATUS.NOT_FOUND, { error: "Task not found" });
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
            case "invalid_input":
              json(res, HTTP_STATUS.BAD_REQUEST, { error: result.message });
              return;
            case "execution_replaced":
              json(res, HTTP_STATUS.CONFLICT, {
                error: "Task execution was replaced; retry the request",
              });
              return;
            case "resume_failed":
            case "failed":
              json(res, HTTP_STATUS.INTERNAL_SERVER_ERROR, {
                error: result.message,
              });
              return;
          }
        }

        // PUT /api/v1/tasks/:id/title
        const titlePutMatch = url.match(
          /^\/api\/v1\/tasks\/([^/]+)\/title\/?$/,
        );
        if (titlePutMatch && req.method === "PUT") {
          const taskId = decodeURIComponent(titlePutMatch[1]);
          const result = await deps.taskMutations.setTitle(taskId, async () => {
            const parsed = await parseJsonBody<{ value?: string }>(
              req,
              readBody,
            );
            return parsed.ok
              ? { kind: "ok", value: parsed.body.value }
              : { kind: "invalid_json" };
          });
          switch (result.kind) {
            case "ok":
              json(res, HTTP_STATUS.OK, { title: result.title });
              return;
            case "not_found":
              json(res, HTTP_STATUS.NOT_FOUND, { error: "Task not found" });
              return;
            case "invalid_input":
              json(res, HTTP_STATUS.BAD_REQUEST, { error: result.message });
              return;
          }
        }

        // POST /api/v1/tasks/bootstrap
        if (url === "/api/v1/tasks/bootstrap" && req.method === "POST") {
          const result = await deps.taskMutations.bootstrap();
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

        // POST /api/v1/tasks/:id/compact
        const compactTaskMatch = url.match(
          /^\/api\/v1\/tasks\/([^/?]+)\/compact\/?$/,
        );
        if (compactTaskMatch && req.method === "POST") {
          const taskId = decodeURIComponent(compactTaskMatch[1]);
          const result = await deps.taskCompact.compact(
            taskId,
            async () => {
              try {
                const body = JSON.parse(await readBody(req)) as {
                  prompt?: unknown;
                };
                return { kind: "ok", prompt: body.prompt };
              } catch {
                return { kind: "invalid_json" };
              }
            },
            () => {
              json(res, HTTP_STATUS.ACCEPTED, { status: "accepted" });
            },
          );
          switch (result.kind) {
            case "accepted":
              return;
            case "not_found":
              json(res, HTTP_STATUS.NOT_FOUND, { error: "Task not found" });
              return;
            case "invalid_input":
              json(res, HTTP_STATUS.BAD_REQUEST, { error: result.message });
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
            case "agent_not_ready":
              json(res, HTTP_STATUS.SERVICE_UNAVAILABLE, {
                error: "Agent not ready yet",
              });
              return;
            case "resume_failed":
              json(res, HTTP_STATUS.INTERNAL_SERVER_ERROR, {
                error: result.message,
              });
              return;
            case "busy":
              json(res, HTTP_STATUS.CONFLICT, {
                error: result.message,
                ...(result.busyKind !== undefined
                  ? { busyKind: result.busyKind }
                  : {}),
              });
              return;
            case "already_pending":
              json(res, HTTP_STATUS.CONFLICT, {
                error: "Task already has a pending compact summary",
              });
              return;
            case "session_unavailable":
              json(res, HTTP_STATUS.SERVICE_UNAVAILABLE, {
                error: "Task is not available for the current agent",
              });
              return;
          }
        }

        // POST /api/v1/tasks/:id/clear
        const clearTaskMatch = url.match(
          /^\/api\/v1\/tasks\/([^/?]+)\/clear\/?$/,
        );
        if (clearTaskMatch && req.method === "POST") {
          const taskId = decodeURIComponent(clearTaskMatch[1]);
          const result = await deps.taskMutations.clear(taskId, async () => {
            let body: { cwd?: string; agentId?: unknown } = {};
            try {
              const raw = await readBody(req);
              if (raw) {
                body = JSON.parse(raw) as {
                  cwd?: string;
                  agentId?: unknown;
                };
              }
            } catch {
              return { kind: "invalid_json" };
            }
            return { kind: "ok", cwd: body.cwd, agentId: body.agentId };
          });
          switch (result.kind) {
            case "ok":
              json(res, HTTP_STATUS.OK, result.data);
              return;
            case "not_found":
              json(res, HTTP_STATUS.NOT_FOUND, {
                error: result.message ?? "Task not found",
              });
              return;
            case "manager_unavailable":
              json(res, HTTP_STATUS.SERVICE_UNAVAILABLE, {
                error: "Task manager not available",
              });
              return;
            case "busy":
              json(res, HTTP_STATUS.CONFLICT, { error: result.message });
              return;
            case "invalid_input":
              json(res, HTTP_STATUS.BAD_REQUEST, { error: result.message });
              return;
            case "agent_unavailable":
              json(res, HTTP_STATUS.SERVICE_UNAVAILABLE, {
                error: result.message,
                agentId: result.agentId,
              });
              return;
          }
        }

        // POST /api/v1/tasks/:id/archive
        const archiveMatch = url.match(
          /^\/api\/v1\/tasks\/([^/]+)\/archive\/?(?:\?.*)?$/,
        );
        if (archiveMatch && req.method === "POST") {
          const taskId = decodeURIComponent(archiveMatch[1]);
          const result = deps.taskMutations.archive(taskId);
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

        // POST /api/v1/tasks/:id/unarchive
        const unarchiveMatch = url.match(
          /^\/api\/v1\/tasks\/([^/]+)\/unarchive\/?(?:\?.*)?$/,
        );
        if (unarchiveMatch && req.method === "POST") {
          const taskId = decodeURIComponent(unarchiveMatch[1]);
          const result = deps.taskMutations.unarchive(taskId);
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
              });
              return;
          }
        }

        // --- Task CRUD: /api/v1/tasks/:id ---
        const taskIdMatch = path.match(/^\/api\/v1\/tasks\/([^/]+)\/?$/);
        if (taskIdMatch) {
          const taskId = decodeURIComponent(taskIdMatch[1]);

          // GET /api/v1/tasks/:id
          if (req.method === "GET") {
            const warm = requestParams.get("warm") === "1";
            const result = deps.taskReads.getDetail({
              caller: toHttpCaller(principalByRequest.get(req)),
              taskId,
              warm,
            });
            if (result.kind === "not_found") {
              json(res, HTTP_STATUS.NOT_FOUND, { error: "Task not found" });
              return;
            }
            json(res, HTTP_STATUS.OK, result.data, req);
            return;
          }

          // DELETE /api/v1/tasks/:id
          if (req.method === "DELETE") {
            await handleDeleteTaskRoute({
              req,
              res,
              taskId,
              principal: getPrincipal(req),
              clientOpId: getValidatedClientOpId(req),
              taskMutations: deps.taskMutations,
              json,
            });
            return;
          }
        }

        // POST /api/v1/tasks (create new task)
        if (url === "/api/v1/tasks" && req.method === "POST") {
          const clientOpId = getValidatedClientOpId(req);
          if (!deps.taskOps) {
            json(res, HTTP_STATUS.SERVICE_UNAVAILABLE, {
              error: "Task manager not available",
            });
            return;
          }
          let body: {
            cwd?: string;
            inheritFromTaskId?: string;
            source?: string;
            parentId?: string;
            title?: string;
            agentId?: string;
            host?: string;
          };
          try {
            const raw = JSON.parse(await readBody(req)) as unknown;
            const parsed = TaskCreateCoordinateSchema.safeParse(raw);
            if (!parsed.success) {
              const field = parsed.error.issues[0]?.path[0];
              json(res, HTTP_STATUS.BAD_REQUEST, {
                error: `${field === "host" ? "host" : "agentId"} must be a string`,
              });
              return;
            }
            body = raw as typeof body;
          } catch {
            json(res, HTTP_STATUS.BAD_REQUEST, { error: "Invalid JSON" });
            return;
          }
          const requestPrincipal = principalByRequest.get(req);
          const caller: HttpTaskCaller =
            requestPrincipal?.scope === "host"
              ? { kind: "host", name: requestPrincipal.name }
              : { kind: "user", tokenName: requestPrincipal?.name };
          try {
            const outcome = await deps.taskMutations.createFromRest(caller, {
              cwd: body.cwd,
              inheritFromTaskId: body.inheritFromTaskId,
              source: body.source,
              parentId: body.parentId,
              title: body.title,
              agentId: body.agentId,
              host: body.host,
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
              ...(requestPrincipal?.scope === "host"
                ? {
                    model: created.task.model,
                    thinking: created.task.thinking,
                  }
                : {}),
              workflowStatus: created.task.workflowStatus,
              source: created.task.source,
              configOptions: session.configOptions,
              agentCommands: session.agentCommands,
              clientOpId: clientOpId ?? undefined,
            });
          } catch (err) {
            respondCreateTaskError(res, err);
          }
          return;
        }

        // GET /api/v1/tasks/:id/events
        const eventsMatch = path.match(/^\/api\/v1\/tasks\/([^/]+)\/events$/);
        if (eventsMatch && req.method === "GET") {
          const taskId = decodeURIComponent(eventsMatch[1]);
          const excludeThinking = requestParams.get("thinking") === "0";
          const afterRaw = requestParams.get("after");
          const afterSeq = afterRaw != null ? Number(afterRaw) : undefined;
          const beforeRaw = requestParams.get("before");
          const beforeSeq = beforeRaw != null ? Number(beforeRaw) : undefined;
          const upToRaw = requestParams.get("upTo");
          const upToSeq = upToRaw != null ? Number(upToRaw) : undefined;
          const textRaw = requestParams.get("text");
          const text =
            textRaw !== null && textRaw.length > 0 ? textRaw : undefined;
          const limitRaw = requestParams.get("limit");
          const limit =
            limitRaw != null
              ? Math.max(1, Math.min(10000, Number(limitRaw)))
              : undefined;
          const result = deps.taskReads.getEvents({
            caller: toHttpCaller(principalByRequest.get(req)),
            taskId,
            excludeThinking,
            afterSeq,
            beforeSeq,
            upToSeq,
            text,
            limit,
          });
          if (result.kind === "not_found") {
            json(res, HTTP_STATUS.NOT_FOUND, { error: "Task not found" });
            return;
          }
          json(res, HTTP_STATUS.OK, result.data, req);
          return;
        }

        // GET /api/v1/events/stream — global SSE stream
        if (url.startsWith("/api/v1/events/stream") && req.method === "GET") {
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
          return;
        }

        // --- Attachments (task-scoped) ---
        // POST /api/v1/tasks/:id/attachments
        const imgUploadMatch = url.match(ATTACHMENT_UPLOAD_ROUTE_RE);
        if (imgUploadMatch && req.method === "POST") {
          const taskId = decodeURIComponent(imgUploadMatch[1]);
          if (!SAFE_ID.test(taskId)) {
            json(res, HTTP_STATUS.BAD_REQUEST, { error: "Invalid task ID" });
            return;
          }
          const ctype = req.headers["content-type"] ?? "";
          if (!ctype.toLowerCase().startsWith("multipart/form-data")) {
            json(res, HTTP_STATUS.BAD_REQUEST, {
              error: "Expected multipart/form-data",
            });
            return;
          }
          await handleAttachmentUpload(req, res, taskId, deps);
          return;
        }

        // GET /api/v1/tasks/:id/attachments/:file
        const imgGetMatch = url.match(
          /^\/api\/v1\/tasks\/([^/]+)\/attachments\/([^/?]+)(\?.*)?$/,
        );
        if (imgGetMatch && req.method === "GET") {
          const taskId = decodeURIComponent(imgGetMatch[1]);
          const file = decodeURIComponent(imgGetMatch[2]);
          const params = new URLSearchParams(url.split("?")[1] ?? "");
          const sig = params.get("sig") ?? "";
          const exp = params.get("exp") ?? "";
          const basePath = `/api/v1/tasks/${taskId}/attachments/${file}`;
          if (!verifyAttachmentSig(basePath, exp, sig, deps.attachmentSecret)) {
            res.writeHead(HTTP_STATUS.UNAUTHORIZED, {
              "Content-Type": "application/json",
            });
            res.end(JSON.stringify({ error: "Unauthorized" }));
            return;
          }
          const filePath = join(
            deps.dataDir,
            "tasks",
            taskId,
            "attachments",
            file,
          );
          if (!filePath.startsWith(join(deps.dataDir, "tasks"))) {
            res.writeHead(HTTP_STATUS.FORBIDDEN);
            res.end("Forbidden");
            return;
          }
          const row = deps.attachments.getAttachmentByFile(taskId, file);
          try {
            const fileData = await readFile(filePath);
            const mime =
              row?.mime ??
              (MIME[extname(filePath)] || "application/octet-stream");
            const headers: Record<string, string> = {
              "Content-Type": mime,
              "Cache-Control": "public, max-age=31536000, immutable",
              "X-Content-Type-Options": "nosniff",
            };
            if (row) {
              const disposition = isInlineMime(mime) ? "inline" : "attachment";
              headers["Content-Disposition"] = buildContentDisposition(
                disposition,
                row.name,
              );
            }
            res.writeHead(HTTP_STATUS.OK, headers);
            res.end(fileData);
          } catch {
            res.writeHead(HTTP_STATUS.NOT_FOUND);
            res.end("Not found");
          }
          return;
        }

        // --- Inbox messages ---
        if (url === "/api/v1/messages" && req.method === "POST") {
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
          return;
        }

        if (url === "/api/v1/messages" && req.method === "GET") {
          json(res, HTTP_STATUS.OK, { messages: deps.inbox.list() });
          return;
        }

        if (url.startsWith("/api/v1/messages/")) {
          const tail = url.slice("/api/v1/messages/".length);

          const consumeMatch = tail.match(/^([^/?]+)\/consume\/?$/);
          if (consumeMatch && req.method === "POST") {
            const id = decodeURIComponent(consumeMatch[1]);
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

          const ackPost = tail.match(/^([^/?]+)\/ack\/?$/);
          const idOnly = tail.match(/^([^/?]+)\/?$/);
          const isAck =
            (ackPost !== null && req.method === "POST") ||
            (idOnly !== null && req.method === "DELETE");
          if (isAck) {
            const id = decodeURIComponent((ackPost ?? idOnly)![1]);
            const result =
              req.method === "DELETE"
                ? deps.inbox.delete(id)
                : deps.inbox.ack(id);
            if (result.kind === "not_found") {
              json(res, HTTP_STATUS.NOT_FOUND, { error: "Message not found" });
              return;
            }
            json(res, HTTP_STATUS.OK, { ok: true });
            return;
          }

          if (idOnly && req.method === "GET") {
            const id = decodeURIComponent(idOnly[1]);
            const row = deps.inbox.getById(id);
            if (!row) {
              json(res, HTTP_STATUS.NOT_FOUND, { error: "Message not found" });
              return;
            }
            json(res, HTTP_STATUS.OK, row);
            return;
          }
        }

        json(res, HTTP_STATUS.NOT_FOUND, { error: "Not found" });
        return;
      }

      // --- Beta API routes ---
      if (url.startsWith("/api/beta/")) {
        res.setHeader("Content-Type", "application/json");

        // POST /api/beta/clients/:clientId/visibility
        const visMatch = url.match(
          /^\/api\/beta\/clients\/([^/]+)\/visibility$/,
        );
        if (visMatch && req.method === "POST") {
          const clientId = decodeURIComponent(visMatch[1]);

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

          let body: Record<string, unknown>;
          try {
            body = JSON.parse(await readBody(req)) as Record<string, unknown>;
          } catch {
            json(res, HTTP_STATUS.BAD_REQUEST, { error: "Invalid JSON" });
            return;
          }

          if (!sseManager.clients.has(clientId)) {
            json(res, HTTP_STATUS.NOT_FOUND, { error: "Client not found" });
            return;
          }

          if (
            !Array.isArray(body.taskIds) ||
            !body.taskIds.every(
              (id): id is string => typeof id === "string" && id.length > 0,
            )
          ) {
            json(res, HTTP_STATUS.BAD_REQUEST, {
              error: "Missing or invalid 'taskIds' array",
            });
            return;
          }

          deps.visibility?.reportVisibility(clientId, body.taskIds, rev);
          json(res, HTTP_STATUS.OK, { ok: true });
          return;
        }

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
          if (!deps.push) {
            json(res, HTTP_STATUS.NOT_FOUND, { error: "Push not configured" });
            return;
          }
          let body: {
            endpoint?: string;
            keys?: { auth?: string; p256dh?: string };
            clientId?: string;
          };
          try {
            body = JSON.parse(await readBody(req)) as typeof body;
          } catch {
            json(res, HTTP_STATUS.BAD_REQUEST, { error: "Invalid JSON" });
            return;
          }
          if (!body.endpoint || !body.keys?.auth || !body.keys.p256dh) {
            json(res, HTTP_STATUS.BAD_REQUEST, {
              error: "Missing endpoint or keys (auth, p256dh)",
            });
            return;
          }
          deps.push.subscribe({
            endpoint: body.endpoint,
            auth: body.keys.auth,
            p256dh: body.keys.p256dh,
            clientId: body.clientId,
          });
          json(res, HTTP_STATUS.CREATED, { ok: true });
          return;
        }

        if (url === "/api/beta/push/register-client" && req.method === "POST") {
          if (!deps.push) {
            json(res, HTTP_STATUS.NOT_FOUND, { error: "Push not configured" });
            return;
          }
          let body: { clientId?: string; endpoint?: string };
          try {
            body = JSON.parse(await readBody(req)) as typeof body;
          } catch {
            json(res, HTTP_STATUS.BAD_REQUEST, { error: "Invalid JSON" });
            return;
          }
          if (!body.clientId || !body.endpoint) {
            json(res, HTTP_STATUS.BAD_REQUEST, {
              error: "Missing clientId or endpoint",
            });
            return;
          }
          deps.push.registerClient(body.clientId, body.endpoint);
          json(res, HTTP_STATUS.OK, { ok: true });
          return;
        }

        if (url === "/api/beta/push/unsubscribe" && req.method === "POST") {
          if (!deps.push) {
            json(res, HTTP_STATUS.NOT_FOUND, { error: "Push not configured" });
            return;
          }
          let body: { endpoint?: string };
          try {
            body = JSON.parse(await readBody(req)) as typeof body;
          } catch {
            json(res, HTTP_STATUS.BAD_REQUEST, { error: "Invalid JSON" });
            return;
          }
          if (body.endpoint) {
            deps.push.unsubscribe(body.endpoint);
          }
          json(res, HTTP_STATUS.OK, { ok: true });
          return;
        }

        json(res, HTTP_STATUS.NOT_FOUND, { error: "Not found" });
        return;
      }

      // --- Static files ---
      let staticPath = url.split("?")[0] ?? url;
      const htmlEntry = HTML_ENTRYPOINTS.find((e) => e.urlPath === staticPath);
      if (htmlEntry) staticPath = "/" + htmlEntry.file;
      const filePath = join(deps.publicDir, staticPath);
      if (!filePath.startsWith(deps.publicDir)) {
        res.writeHead(HTTP_STATUS.FORBIDDEN);
        res.end("Forbidden");
        return;
      }
      try {
        const data = await readFile(filePath);
        const ext = extname(filePath);
        const base = filePath.slice(filePath.lastIndexOf("/") + 1);
        const isHashedAsset = /\.[A-Za-z0-9_-]{8,}\.(js|css)$/.test(base);
        const isVendoredLib = staticPath.startsWith("/lib/");
        const cacheControl =
          isHashedAsset || isVendoredLib
            ? "public, max-age=31536000, immutable"
            : "no-cache";
        const headers: Record<string, string> = {
          "Content-Type": MIME[ext] ?? "application/octet-stream",
          "Cache-Control": cacheControl,
        };
        if (htmlEntry) headers["Content-Security-Policy"] = CSP_POLICY;
        res.writeHead(HTTP_STATUS.OK, headers);
        res.end(data);
      } catch {
        res.writeHead(HTTP_STATUS.NOT_FOUND);
        res.end("Not found");
      }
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
