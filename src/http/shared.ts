import { gzipSync } from "node:zlib";
import type { IncomingMessage, ServerResponse } from "node:http";
import type {
  AttachmentMetaPort,
  LinkSyncOwnerPort,
  OpsPersistencePort,
  PushSubscriptionPort,
  ShareRouteHandler,
  VisibilityCoordinatorPort,
} from "../api/index.ts";
import type { InboxService } from "../api/index.ts";
import type { SystemService } from "../api/index.ts";
import type {
  HostCaller,
  TaskBashService,
  TaskCompactService,
  TaskMutationService,
  TaskPermissionService,
  TaskPromptService,
  UserCaller,
} from "../api/index.ts";
import type { TaskOps } from "../api/index.ts";
import type { TokenRecord } from "../auth-store.ts";
import type { Config } from "../config.ts";
import type { SseManager } from "../sse-manager.ts";
import type { TicketStore } from "../sse-ticket.ts";
import type { ActiveOpKeySet } from "./ops-adapter.ts";

export type RouteDispatchResult = boolean | Promise<void>;

export const MIME: Record<string, string> = {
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

export interface RequestHandlerDeps {
  taskOps: TaskOps;
  taskPrompt: TaskPromptService;
  taskBash: TaskBashService;
  taskCompact: TaskCompactService;
  taskPermissions: TaskPermissionService;
  taskMutations: TaskMutationService;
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

import type { AuthStore } from "../auth-store.ts";

export type RequestHandler = ((
  req: IncomingMessage,
  res: ServerResponse,
) => Promise<void>) & {
  readonly activeOpKeys: ActiveOpKeySet;
};

export interface RouteContext {
  req: IncomingMessage;
  res: ServerResponse;
  url: string;
  path: string;
  requestParams: URLSearchParams;
  deps: RequestHandlerDeps;
  readBody: (req: IncomingMessage) => Promise<string>;
}

/** Read the full request body as a string. */
export function readBodyRaw(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      resolve(Buffer.concat(chunks).toString());
    });
    req.on("error", reject);
  });
}

export async function parseJsonBody<T>(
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
export function json(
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

export const principalByRequest = new WeakMap<IncomingMessage, TokenRecord>();

export function getPrincipal(req: IncomingMessage): TokenRecord | undefined {
  return principalByRequest.get(req);
}

export function toHttpCaller(
  principal: TokenRecord | undefined,
): UserCaller | HostCaller {
  return principal?.scope === "host"
    ? { kind: "host", name: principal.name }
    : { kind: "user", tokenName: principal?.name };
}

export function toUserCaller(
  principal: TokenRecord | undefined,
): UserCaller | null {
  if (principal?.scope === "host") return null;
  return { kind: "user", tokenName: principal?.name };
}
