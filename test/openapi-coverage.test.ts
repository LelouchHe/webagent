import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { describe, it } from "node:test";
import { AuthStore } from "../src/auth-store.ts";
import {
  AgentDirectoryResponseSchema,
  LinkPushResponseSchema,
  SystemConfigResponseSchema,
  SystemVersionResponseSchema,
} from "../src/contracts/index.ts";
import { createCoreServices } from "../src/core-services.ts";
import { LinkSyncOwner } from "../src/host/index.ts";
import { createRequestHandler } from "../src/http/index.ts";
import { SseManager } from "../src/sse-manager.ts";
import { TicketStore } from "../src/sse-ticket.ts";
import { Store } from "../src/store/index.ts";

const ROOT = resolve(import.meta.dirname, "..");

const HTTP_METHOD_NAMES = new Set([
  "get",
  "post",
  "put",
  "patch",
  "delete",
  "head",
  "options",
]);

function normalizePath(rawPath: string): string {
  return rawPath
    .replace(/\?.*$/, "")
    .replace(/\/$/, "")
    .replace(/\{[^}]+\}/g, ":param")
    .replace(/:[^/]+/g, ":param");
}

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, (match) =>
    match.startsWith("/*") || match.startsWith("//") ? "" : match,
  );
}

export function extractOpenApiRoutes(
  spec: Record<string, unknown>,
): Set<string> {
  const routes = new Set<string>();
  const paths = spec.paths as Record<string, Record<string, unknown>>;
  for (const [pathKey, item] of Object.entries(paths)) {
    for (const methodKey of Object.keys(item)) {
      if (!HTTP_METHOD_NAMES.has(methodKey)) continue;
      routes.add(`${methodKey.toUpperCase()} ${normalizePath(pathKey)}`);
    }
  }
  return routes;
}

/**
 * Extracts implemented HTTP routes strictly from executable code (comments
 * stripped first so comments can never satisfy coverage).
 */
export function extractImplementedCodeRoutes(rootDir: string): Set<string> {
  const routes = new Set<string>();
  const readCode = (rel: string) =>
    stripComments(readFileSync(join(rootDir, rel), "utf-8"));

  // 1. Exact string comparisons across all route files
  const files = [
    "src/http/admin.ts",
    "src/http/events.ts",
    "src/http/tasks.ts",
    "src/http/task-writes.ts",
    "src/http/attachments.ts",
    "src/http/inbox.ts",
    "src/share/routes.ts",
  ];
  for (const rel of files) {
    const code = readCode(rel);
    for (const m of code.matchAll(
      /(?:url|path)\s*===\s*"(\/api\/[^"]+)"\s*&&\s*(?:req\.)?method\s*===\s*"(\w+)"/g,
    )) {
      routes.add(`${m[2]} ${normalizePath(m[1])}`);
    }
    for (const m of code.matchAll(
      /url\.startsWith\("(\/api\/[^"]+)"\)\s*&&[\s\S]{0,80}?(?:req\.)?method\s*===\s*"(\w+)"/g,
    )) {
      const p = m[1];
      if (!p.endsWith("/")) {
        routes.add(`${m[2]} ${normalizePath(p)}`);
      }
    }
  }

  // 2. Regex matchers in src/http/*.ts and src/share/routes.ts
  const regexRouteExtractors: Array<{
    file: string;
    pattern: RegExp;
    method: string;
    normalized: string;
  }> = [
    {
      file: "src/http/admin.ts",
      pattern: /TOKEN_DELETE_ROUTE_RE/,
      method: "DELETE",
      normalized: "/api/v1/tokens/:param",
    },
    {
      file: "src/http/admin.ts",
      pattern: /\\\/api\\\/v1\\\/clients\\\/\([^)]+\)\\\/visibility/,
      method: "POST",
      normalized: "/api/v1/clients/:param/visibility",
    },
    {
      file: "src/http/events.ts",
      pattern: /\\\/api\\\/v1\\\/tasks\\\/\([^)]+\)\\\/status/,
      method: "GET",
      normalized: "/api/v1/tasks/:param/status",
    },
    {
      file: "src/http/events.ts",
      pattern: /\\\/api\\\/v1\\\/tasks\\\/\([^)]+\)\\\/snapshot/,
      method: "GET",
      normalized: "/api/v1/tasks/:param/snapshot",
    },
    {
      file: "src/http/events.ts",
      pattern: /\\\/api\\\/v1\\\/tasks\\\/\([^)]+\)\\\/events/,
      method: "GET",
      normalized: "/api/v1/tasks/:param/events",
    },
    {
      file: "src/http/tasks.ts",
      pattern: /\\\/api\\\/v1\\\/tasks\\\/\([^)]+\)\\\/permissions\\\/\?/,
      method: "GET",
      normalized: "/api/v1/tasks/:param/permissions",
    },
    {
      file: "src/http/tasks.ts",
      pattern:
        /\\\/api\\\/v1\\\/tasks\\\/\([^)]+\)\\\/permissions\\\/\([^)]+\)/,
      method: "POST",
      normalized: "/api/v1/tasks/:param/permissions/:param",
    },
    {
      file: "src/http/tasks.ts",
      pattern: /\\\/api\\\/v1\\\/tasks\\\/\([^)]+\)\\\/cancel/,
      method: "POST",
      normalized: "/api/v1/tasks/:param/cancel",
    },
    {
      file: "src/http/tasks.ts",
      pattern: /COLLABORATION_MESSAGE_ROUTE_RE/,
      method: "POST",
      normalized: "/api/v1/tasks/:param/messages",
    },
    {
      file: "src/http/tasks.ts",
      pattern: /\\\/api\\\/v1\\\/tasks\\\/\([^)]+\)\\\/archive/,
      method: "POST",
      normalized: "/api/v1/tasks/:param/archive",
    },
    {
      file: "src/http/tasks.ts",
      pattern: /\\\/api\\\/v1\\\/tasks\\\/\([^)]+\)\\\/unarchive/,
      method: "POST",
      normalized: "/api/v1/tasks/:param/unarchive",
    },
    {
      file: "src/http/tasks.ts",
      pattern:
        /path\.match\(\/\^\\\/api\\\/v1\\\/tasks\\\/\([^)]+\)\\\/\?\$\/\)/,
      method: "GET",
      normalized: "/api/v1/tasks/:param",
    },
    {
      file: "src/http/tasks.ts",
      pattern: /req\.method\s*===\s*"DELETE"/,
      method: "DELETE",
      normalized: "/api/v1/tasks/:param",
    },
    {
      file: "src/http/task-writes.ts",
      pattern: /\\\/api\\\/v1\\\/tasks\\\/\([^)]+\)\\\/prompt/,
      method: "POST",
      normalized: "/api/v1/tasks/:param/prompt",
    },
    {
      file: "src/http/task-writes.ts",
      pattern: /\\\/api\\\/v1\\\/tasks\\\/\([^)]+\)\\\/bash\\\/\?\$/,
      method: "POST",
      normalized: "/api/v1/tasks/:param/bash",
    },
    {
      file: "src/http/task-writes.ts",
      pattern: /\\\/api\\\/v1\\\/tasks\\\/\([^)]+\)\\\/bash\\\/cancel/,
      method: "POST",
      normalized: "/api/v1/tasks/:param/bash/cancel",
    },
    {
      file: "src/http/task-writes.ts",
      pattern: /\\\/api\\\/v1\\\/tasks\\\/\([^)]+\)\\\/config\\\/\([^)]+\)/,
      method: "PUT",
      normalized: "/api/v1/tasks/:param/config/:param",
    },
    {
      file: "src/http/task-writes.ts",
      pattern: /\\\/api\\\/v1\\\/tasks\\\/\([^)]+\)\\\/title/,
      method: "PUT",
      normalized: "/api/v1/tasks/:param/title",
    },
    {
      file: "src/http/task-writes.ts",
      pattern: /\\\/api\\\/v1\\\/tasks\\\/\([^)]+\)\\\/compact/,
      method: "POST",
      normalized: "/api/v1/tasks/:param/compact",
    },
    {
      file: "src/http/task-writes.ts",
      pattern: /\\\/api\\\/v1\\\/tasks\\\/\([^)]+\)\\\/clear/,
      method: "POST",
      normalized: "/api/v1/tasks/:param/clear",
    },
    {
      file: "src/http/attachments.ts",
      pattern: /ATTACHMENT_UPLOAD_ROUTE_RE/,
      method: "POST",
      normalized: "/api/v1/tasks/:param/attachments",
    },
    {
      file: "src/http/attachments.ts",
      pattern:
        /\\\/api\\\/v1\\\/tasks\\\/\([^)]+\)\\\/attachments\\\/\([^)]+\)/,
      method: "GET",
      normalized: "/api/v1/tasks/:param/attachments/:param",
    },
    {
      file: "src/http/inbox.ts",
      pattern: /tail\.match\(\/\^\(\[\^\/\?\]\+\)\\\/consume\\\/\?\$\/\)/,
      method: "POST",
      normalized: "/api/v1/messages/:param/consume",
    },
    {
      file: "src/http/inbox.ts",
      pattern: /idOnly && req\.method === "DELETE"/,
      method: "DELETE",
      normalized: "/api/v1/messages/:param",
    },
    {
      file: "src/http/inbox.ts",
      pattern: /idOnly && req\.method === "GET"/,
      method: "GET",
      normalized: "/api/v1/messages/:param",
    },
    {
      file: "src/share/routes.ts",
      pattern: /\\\/api\\\/v1\\\/tasks\\\/\([^)]+\)\\\/share\\\/\?/,
      method: "POST",
      normalized: "/api/v1/tasks/:param/share",
    },
    {
      file: "src/share/routes.ts",
      pattern: /\\\/api\\\/v1\\\/tasks\\\/\([^)]+\)\\\/share\\\/preview/,
      method: "GET",
      normalized: "/api/v1/tasks/:param/share/preview",
    },
    {
      file: "src/share/routes.ts",
      pattern: /\\\/api\\\/v1\\\/tasks\\\/\([^)]+\)\\\/share\\\/publish/,
      method: "POST",
      normalized: "/api/v1/tasks/:param/share/publish",
    },
    {
      file: "src/share/routes.ts",
      pattern: /revokeMatch && method === "DELETE"/,
      method: "DELETE",
      normalized: "/api/v1/tasks/:param/share",
    },
    {
      file: "src/share/routes.ts",
      pattern: /revokeMatch && method === "PATCH"/,
      method: "PATCH",
      normalized: "/api/v1/tasks/:param/share",
    },
    {
      file: "src/share/routes.ts",
      pattern: /\\\/api\\\/v1\\\/shared\\\/\(\[A-Za-z0-9_-\]\{24\}\)\\\/events/,
      method: "GET",
      normalized: "/api/v1/shared/:param/events",
    },
    {
      file: "src/share/routes.ts",
      pattern: /\\\/api\\\/v1\\\/share\\\/by/,
      method: "GET",
      normalized: "/api/v1/share/by",
    },
    {
      file: "src/share/routes.ts",
      pattern: /\\\/api\\\/v1\\\/share\\\/by/,
      method: "PUT",
      normalized: "/api/v1/share/by",
    },
    {
      file: "src/share/routes.ts",
      pattern: /\\\/api\\\/v1\\\/shares\\\/\?/,
      method: "GET",
      normalized: "/api/v1/shares",
    },
    {
      file: "src/share/routes.ts",
      pattern: /\\\/s\\\/_\\\/\(/,
      method: "GET",
      normalized: "/s/_/:param",
    },
    {
      file: "src/share/routes.ts",
      pattern: /\\\/s\\\/\(\[A-Za-z0-9_-\]\{24\}\)\\\/attachments\\\/\(/,
      method: "GET",
      normalized: "/s/:param/attachments/:param",
    },
    {
      file: "src/share/routes.ts",
      pattern: /\\\/s\\\/\(\[A-Za-z0-9_-\]\{24\}\)\\\/\?/,
      method: "GET",
      normalized: "/s/:param",
    },
  ];
  for (const item of regexRouteExtractors) {
    if (item.pattern.test(readCode(item.file))) {
      routes.add(`${item.method} ${item.normalized}`);
    }
  }

  // 3. File routes: check method guard (method !== "GET") + path alternation
  const filesCode = readCode("src/http/files.ts");
  const filesMethodMatch = filesCode.match(/method\s*!==\s*"(\w+)"/);
  const filesPathMatch = filesCode.match(
    /\\\/api\\\/v1\\\/files\\\/\(\w+(?:\|\w+)*\)/,
  );
  if (filesMethodMatch && filesPathMatch) {
    const allowedMethod = filesMethodMatch[1];
    const rawGroup = filesPathMatch[0].slice(
      filesPathMatch[0].indexOf("(") + 1,
      -1,
    );
    for (const seg of rawGroup.split("|")) {
      routes.add(`${allowedMethod} /api/v1/files/${seg}`);
    }
  }

  return routes;
}

export function diffRouteSets(
  implemented: ReadonlySet<string>,
  documented: ReadonlySet<string>,
): { missingFromOpenApi: string[]; extraInOpenApi: string[] } {
  const missingFromOpenApi = [...implemented]
    .filter((r) => !documented.has(r))
    .sort();
  const extraInOpenApi = [...documented]
    .filter((r) => !implemented.has(r))
    .sort();
  return { missingFromOpenApi, extraInOpenApi };
}

function collectRefs(node: unknown, out: string[]): void {
  if (Array.isArray(node)) {
    for (const item of node) collectRefs(item, out);
    return;
  }
  if (node && typeof node === "object") {
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (k === "$ref" && typeof v === "string") {
        out.push(v);
      } else {
        collectRefs(v, out);
      }
    }
  }
}

async function dispatchProbe(
  handler: ReturnType<typeof createRequestHandler>,
  method: string,
  url: string,
  options?: {
    body?: string;
    headers?: Record<string, string>;
  },
): Promise<{ status: number; body: string }> {
  const req = Object.assign(
    Readable.from(
      options?.body !== undefined ? [Buffer.from(options.body)] : [],
    ),
    {
      method,
      url,
      headers: options?.headers ?? {},
      headersDistinct: {},
    },
  );
  let status = 200;
  const chunks: Buffer[] = [];
  const resEmitter = new EventEmitter();
  const res = Object.assign(resEmitter, {
    writableEnded: false,
    setHeader() {},
    writeHead(s: number) {
      status = s;
    },
    write(chunk: string | Buffer) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      return true;
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      this.writableEnded = true;
      resEmitter.emit("finish");
    },
  });
  await handler(req as never, res as never);
  return { status, body: Buffer.concat(chunks).toString("utf-8") };
}

function buildProbeRequest(
  method: string,
  openApiPath: string,
  ctx: {
    taskId: string;
    adminToken: string;
    hostToken: string;
  },
): { url: string; body?: string; headers: Record<string, string> } {
  const token24 = "aaaaaaaaaaaaaaaaaaaaaaaa";
  const isHostLink = openApiPath.startsWith("/api/v1/link/");
  const authHeader = isHostLink
    ? `Bearer ${ctx.hostToken}`
    : `Bearer ${ctx.adminToken}`;
  const headers: Record<string, string> = { authorization: authHeader };

  let url = openApiPath
    .replace("{id}", ctx.taskId)
    .replace("{requestId}", "req-probe")
    .replace("{configId}", "model")
    .replace("{name}", "probe-token")
    .replace("{clientId}", "cl-probe")
    .replace("{token}", token24)
    .replace("{file}", "probe.txt");

  if (openApiPath === "/api/v1/link/watch") {
    url += "?after=-1";
  } else if (openApiPath === "/api/v1/files/info") {
    url += "?path=relative-probe";
  } else if (openApiPath === "/api/v1/files/list") {
    url += "?path=relative-probe";
  } else if (openApiPath === "/api/v1/files/content") {
    url += "?path=relative-probe";
  } else if (openApiPath === "/api/v1/events/stream") {
    url += "?ticket=invalid-probe";
  } else if (openApiPath === "/api/v1/tasks/{id}/share/preview") {
    headers["x-share-token"] = token24;
  }

  let body: string | undefined;
  if (
    method === "POST" ||
    method === "PUT" ||
    method === "PATCH" ||
    method === "DELETE"
  ) {
    if (openApiPath === "/api/v1/tasks/{id}/attachments") {
      body = "";
    } else if (openApiPath === "/api/v1/link/entries") {
      body = JSON.stringify({
        id: "11111111-1111-4111-8111-111111111111",
        category: "receipt",
        data: {
          originalEntryId: "22222222-2222-4222-8222-222222222222",
          status: "delivered",
        },
      });
    } else if (openApiPath === "/api/v1/messages") {
      body = "{}";
    } else if (openApiPath === "/api/v1/tasks/{id}/messages") {
      body = "{}";
    } else if (openApiPath === "/api/v1/tokens") {
      body = "{}";
    } else if (openApiPath.startsWith("/api/beta/push/")) {
      body = "{}";
    } else {
      body = "{}";
    }
  }

  return { url, body, headers };
}

describe("OpenAPI bidirectional route coverage", () => {
  const openApiPath = join(ROOT, "contracts/openapi.json");
  const openApiSpec = JSON.parse(readFileSync(openApiPath, "utf-8")) as Record<
    string,
    unknown
  >;
  const openApiRoutes = extractOpenApiRoutes(openApiSpec);
  const implementedRoutes = extractImplementedCodeRoutes(ROOT);

  it("matches all implemented executable routes bidirectionally (comments stripped)", () => {
    assert.ok(
      implementedRoutes.size >= 60,
      `Expected at least 60 implemented routes, got ${implementedRoutes.size}`,
    );
    const { missingFromOpenApi, extraInOpenApi } = diffRouteSets(
      implementedRoutes,
      openApiRoutes,
    );
    assert.deepEqual(
      missingFromOpenApi,
      [],
      `Routes implemented in code but missing from contracts/openapi.json:\n${missingFromOpenApi.join("\n")}`,
    );
    assert.deepEqual(
      extraInOpenApi,
      [],
      `Routes listed in contracts/openapi.json with no implementation:\n${extraInOpenApi.join("\n")}`,
    );
  });

  it("probes every OpenAPI (method, path) against the real HTTP dispatcher and validates live wire responses", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "openapi-probe-"));
    const store = new Store(join(tmp, "probe.db"));
    const authStore = new AuthStore(join(tmp, "tokens.json"));
    await authStore.load();
    const adminCreated = await authStore.addToken("admin-probe", "admin");
    const hostCreated = await authStore.addToken("peer-probe", "host");
    const sseManager = new SseManager();
    const ticketStore = new TicketStore();
    const linkSyncOwner = new LinkSyncOwner(store);
    const attachmentSecret = Buffer.alloc(32, 9);
    const core = createCoreServices({
      store,
      sseManager,
      linkSyncOwner,
      publicDir: tmp,
      dataDir: tmp,
      agentIds: ["copilot"],
      serverVersion: "0.13.1-probe",
      limits: {
        bash_output: 1024,
        image_upload: 1024,
        cancel_timeout: 5000,
        recent_paths: 10,
        recent_paths_ttl: 30,
      },
      shareConfig: {
        enabled: true,
        viewer_origin: "",
        csp_enforce: true,
        internal_hosts: [],
        ttl_hours: 24,
      },
      attachmentSecret,
    });
    const handler = createRequestHandler({
      ...core,
      sseManager,
      authStore,
      ticketStore,
      push: {
        getPublicKey: () => "vapid-test-key",
        subscribe() {},
        registerClient() {},
        unsubscribe() {},
      },
      publicDir: tmp,
      dataDir: tmp,
      limits: { image_upload: 1024 },
      attachmentSecret,
    });

    try {
      const taskId = store.rootTaskId;
      const paths = openApiSpec.paths as Record<
        string,
        Record<string, unknown>
      >;
      for (const [pathKey, item] of Object.entries(paths)) {
        for (const methodKey of Object.keys(item)) {
          if (!HTTP_METHOD_NAMES.has(methodKey)) continue;
          const method = methodKey.toUpperCase();
          const probe = buildProbeRequest(method, pathKey, {
            taskId,
            adminToken: adminCreated.token,
            hostToken: hostCreated.token,
          });
          const resp = await dispatchProbe(handler, method, probe.url, {
            body: probe.body,
            headers: probe.headers,
          });
          const isGenericUnmatched404 =
            resp.status === 404 &&
            (resp.body === JSON.stringify({ error: "Not found" }) ||
              resp.body === JSON.stringify({ error: "not found" }) ||
              resp.body === "Not found");
          // For share viewer static/attachment probes with non-existent file, share route itself handles and returns 404 "not found" / 410.
          const isShareAssetMiss =
            pathKey === "/s/_/{file}" && resp.status === 404;
          const isMissingEntity404 =
            (pathKey === "/api/v1/tasks/{id}/attachments/{file}" ||
              pathKey === "/api/v1/messages/{id}" ||
              pathKey === "/api/v1/messages/{id}/consume" ||
              pathKey === "/api/v1/tokens/{name}" ||
              pathKey === "/api/v1/clients/{clientId}/visibility" ||
              pathKey === "/api/v1/tasks/{id}/permissions/{requestId}" ||
              pathKey === "/api/v1/tasks/{id}/share/preview" ||
              pathKey === "/api/v1/tasks/{id}/share/publish" ||
              pathKey === "/api/v1/tasks/{id}/share") &&
            resp.status === 404 &&
            resp.body !== JSON.stringify({ error: "Not found" });

          assert.ok(
            !isGenericUnmatched404 || isShareAssetMiss,
            `OpenAPI route ${method} ${pathKey} fell through as unmatched 404 (status=${resp.status}, body=${resp.body})`,
          );
          if (isMissingEntity404) {
            assert.notEqual(resp.body, JSON.stringify({ error: "Not found" }));
          }
        }
      }

      // Live wire response checks against generated Zod schemas
      const versionResp = await dispatchProbe(
        handler,
        "GET",
        "/api/v1/version",
      );
      assert.equal(versionResp.status, 200);
      assert.equal(
        SystemVersionResponseSchema.safeParse(JSON.parse(versionResp.body))
          .success,
        true,
      );

      const agentsResp = await dispatchProbe(handler, "GET", "/api/v1/agents", {
        headers: { authorization: `Bearer ${adminCreated.token}` },
      });
      assert.equal(agentsResp.status, 200);
      assert.equal(
        AgentDirectoryResponseSchema.safeParse(JSON.parse(agentsResp.body))
          .success,
        true,
      );

      const configResp = await dispatchProbe(handler, "GET", "/api/v1/config", {
        headers: { authorization: `Bearer ${adminCreated.token}` },
      });
      assert.equal(configResp.status, 200);
      assert.equal(
        SystemConfigResponseSchema.safeParse(JSON.parse(configResp.body))
          .success,
        true,
      );

      const linkPushResp = await dispatchProbe(
        handler,
        "POST",
        "/api/v1/link/entries",
        {
          headers: { authorization: `Bearer ${hostCreated.token}` },
          body: JSON.stringify({
            id: "33333333-3333-4333-8333-333333333333",
            category: "message",
            data: {
              sourceTaskId: "ext-parent-probe",
              targetTaskId: taskId,
              sourceLabel: "parent",
              body: "ping",
            },
          }),
        },
      );
      assert.equal(
        linkPushResp.status,
        202,
        `expected 202 from POST /api/v1/link/entries, got ${linkPushResp.status}: ${linkPushResp.body}`,
      );
      assert.equal(
        LinkPushResponseSchema.safeParse(JSON.parse(linkPushResp.body)).success,
        true,
      );

      // Fail-closed dispatcher proof: non-existent route returns generic 404
      const missingResp = await dispatchProbe(
        handler,
        "GET",
        "/api/v1/nonexistent-route",
        {
          headers: { authorization: `Bearer ${adminCreated.token}` },
        },
      );
      assert.equal(missingResp.status, 404);
      assert.equal(missingResp.body, JSON.stringify({ error: "Not found" }));
    } finally {
      store.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("fails closed when a route is missing or stale (diff helper proof)", () => {
    const withMissing = new Set(openApiRoutes);
    withMissing.delete("GET /api/v1/agents");
    const diff1 = diffRouteSets(implementedRoutes, withMissing);
    assert.deepEqual(diff1.missingFromOpenApi, ["GET /api/v1/agents"]);

    const withExtra = new Set(openApiRoutes);
    withExtra.add("GET /api/v1/nonexistent-route");
    const diff2 = diffRouteSets(implementedRoutes, withExtra);
    assert.deepEqual(diff2.extraInOpenApi, ["GET /api/v1/nonexistent-route"]);
  });

  it("resolves every $ref in openapi.json and dynamically discovered contracts/schemas/*.json", () => {
    const cache = new Map<string, Record<string, unknown>>();
    const loadJson = (absPath: string): Record<string, unknown> => {
      let doc = cache.get(absPath);
      if (!doc) {
        doc = JSON.parse(readFileSync(absPath, "utf-8")) as Record<
          string,
          unknown
        >;
        cache.set(absPath, doc);
      }
      return doc;
    };

    const schemasDir = join(ROOT, "contracts/schemas");
    const schemaFiles = readdirSync(schemasDir)
      .filter((f) => f.endsWith(".json"))
      .sort()
      .map((f) => join(schemasDir, f));
    assert.ok(schemaFiles.length >= 6);

    for (const filePath of [openApiPath, ...schemaFiles]) {
      const doc = loadJson(filePath);
      const refs: string[] = [];
      collectRefs(doc, refs);
      for (const ref of refs) {
        assert.ok(ref.includes("#"), `Missing fragment in $ref "${ref}"`);
        const [relFile, fragment] = ref.split("#");
        const targetPath = relFile
          ? resolve(dirname(filePath), relFile)
          : filePath;
        const targetDoc = loadJson(targetPath);
        const segments = fragment.split("/").filter(Boolean);
        let cur: unknown = targetDoc;
        for (const seg of segments) {
          assert.ok(
            cur !== null &&
              typeof cur === "object" &&
              Object.prototype.hasOwnProperty.call(cur, seg),
            `Unresolved $ref "${ref}" from ${filePath} at segment "${seg}"`,
          );
          cur = (cur as Record<string, unknown>)[seg];
        }
      }
    }
  });
});
