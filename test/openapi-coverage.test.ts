import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { describe, it } from "node:test";
import { AuthStore } from "../src/auth-store.ts";
import {
  AgentDirectoryResponseSchema,
  LinkPushResponseSchema,
  SseErrorFrameSchema,
  SseMessageFrameSchema,
  SystemConfigResponseSchema,
  SystemVersionResponseSchema,
} from "../src/contracts/index.ts";
import { createLocalTaskOps } from "./fixtures.ts";
import { createCoreServices } from "../src/core-services.ts";
import {
  createLocalAgentDirectory,
  createLocalTaskServices,
  LinkSyncOwner,
} from "../src/host/index.ts";
import {
  AGENT_PROBE_PATH_RE,
  ATTACHMENT_UPLOAD_ROUTE_RE,
  COLLABORATION_MESSAGE_ROUTE_RE,
  createRequestHandler,
  TOKEN_DELETE_ROUTE_RE,
} from "../src/http/index.ts";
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

const KNOWN_ROUTE_REGEX_CONSTANTS: Record<string, RegExp> = {
  AGENT_PROBE_PATH_RE,
  TOKEN_DELETE_ROUTE_RE,
  COLLABORATION_MESSAGE_ROUTE_RE,
  ATTACHMENT_UPLOAD_ROUTE_RE,
};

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

function regexSourceToNormalizedPaths(rawSource: string): string[] {
  let s = rawSource
    .replace(/^\^/, "")
    .replace(/\$$/, "")
    .replace(/\\\/\?\(\?:\\\?\(\.\*\)\)\?$/, "")
    .replace(/\(\?:\\\?\(\.\*\)\)\?$/, "")
    .replace(/\\\/\?\(\?:\\\?\.\*\)\?$/, "")
    .replace(/\(\?:\\\?\.\*\)\?$/, "")
    .replace(/\\\/\?\(\\\?\.\*\)\?$/, "")
    .replace(/\(\\\?\.\*\)\?$/, "")
    .replace(/\\\/\?$/, "")
    .replace(/\\\//g, "/");

  const altMatch = s.match(/\(([a-z0-9_-]+(?:\|[a-z0-9_-]+)+)\)/i);
  if (altMatch) {
    const alts = altMatch[1].split("|");
    return alts.flatMap((alt) =>
      regexSourceToNormalizedPaths(s.replace(altMatch[0], alt)),
    );
  }

  s = s.replace(/\([^)]+\)/g, ":param");
  return [normalizePath(s)];
}

function extractBalancedBlock(src: string, openBraceIdx: number): string {
  let depth = 0;
  for (let i = openBraceIdx; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}") {
      depth--;
      if (depth === 0) return src.slice(openBraceIdx, i + 1);
    }
  }
  return src.slice(openBraceIdx);
}

function extractMethodsFromExpr(expr: string): string[] {
  const methods = new Set<string>();
  for (const m of expr.matchAll(
    /(?:req\.)?method\s*===\s*"(GET|POST|PUT|PATCH|DELETE)"/g,
  )) {
    methods.add(m[1]);
  }
  return [...methods];
}

function extractVarBoundRoutes(code: string, routes: Set<string>): void {
  const varMatches: Array<{ name: string; paths: string[]; index: number }> =
    [];
  for (const m of code.matchAll(
    /const\s+(\w+)\s*=\s*(?:url|path)\.match\(\s*(?:\/([^;\n]+)\/|([A-Z_]+_RE)),?\s*\)/g,
  )) {
    const varName = m[1];
    const constRegex = m[3] ? KNOWN_ROUTE_REGEX_CONSTANTS[m[3]] : undefined;
    const regexSource = m[2] || constRegex?.source;
    if (!regexSource) continue;
    if (!/^(\^)?\\\/(?:api|s)\\\//.test(regexSource)) continue;
    varMatches.push({
      name: varName,
      paths: regexSourceToNormalizedPaths(regexSource),
      index: m.index,
    });
  }

  for (const vm of varMatches) {
    const tailSlice = code.slice(vm.index);
    const methods = new Set<string>();

    const inlineIfRe = new RegExp(
      `if\\s*\\(\\s*${vm.name}\\s*&&\\s*([^\\n{]+)`,
      "g",
    );
    for (const m of tailSlice.matchAll(inlineIfRe)) {
      for (const method of extractMethodsFromExpr(m[1])) methods.add(method);
    }

    const methodFirstIfRe = new RegExp(
      `if\\s*\\(\\s*([^\\n{]+?)\\s*&&\\s*${vm.name}\\b`,
      "g",
    );
    for (const m of tailSlice.matchAll(methodFirstIfRe)) {
      for (const method of extractMethodsFromExpr(m[1])) methods.add(method);
    }

    const blockIfRe = new RegExp(`if\\s*\\(\\s*${vm.name}\\s*\\)\\s*\\{`);
    const blockMatch = tailSlice.match(blockIfRe);
    if (blockMatch?.index !== undefined) {
      const openIdx = blockMatch.index + blockMatch[0].lastIndexOf("{");
      const block = extractBalancedBlock(tailSlice, openIdx);
      for (const method of extractMethodsFromExpr(block)) methods.add(method);
    }

    const guardRe = new RegExp(
      `if\\s*\\(\\s*!${vm.name}\\s*\\)[\\s\\S]{0,160}?method\\s*!==\\s*"(GET|POST|PUT|PATCH|DELETE)"`,
    );
    const guardMatch = tailSlice.match(guardRe);
    if (guardMatch) methods.add(guardMatch[1]);

    if (methods.size === 0) {
      throw new Error(
        `Unrecognized route matcher for "${vm.name}" (${vm.paths.join(", ")}): no HTTP method extracted (fail closed)`,
      );
    }

    for (const p of vm.paths) {
      for (const method of methods) {
        routes.add(`${method} ${p}`);
      }
    }
  }
}

export function extractRoutesFromCode(rawSrc: string): Set<string> {
  const code = stripComments(rawSrc);
  const routes = new Set<string>();

  for (const m of code.matchAll(
    /(?:url|path)\s*===\s*"(\/(?:api|s)[^"]*)"\s*&&\s*(?:req\.)?method\s*===\s*"(GET|POST|PUT|PATCH|DELETE)"/g,
  )) {
    routes.add(`${m[2]} ${normalizePath(m[1])}`);
  }

  for (const m of code.matchAll(
    /(?:req\.)?method\s*===\s*"(GET|POST|PUT|PATCH|DELETE)"\s*&&\s*(?:url|path)\s*===\s*"(\/(?:api|s)[^"]*)"/g,
  )) {
    routes.add(`${m[1]} ${normalizePath(m[2])}`);
  }

  for (const m of code.matchAll(
    /url\.startsWith\("(\/api\/[^"]+)"\)\s*&&[\s\S]{0,80}?(?:req\.)?method\s*===\s*"(GET|POST|PUT|PATCH|DELETE)"/g,
  )) {
    if (!m[1].endsWith("/")) {
      routes.add(`${m[2]} ${normalizePath(m[1])}`);
    }
  }

  for (const m of code.matchAll(
    /url\.match\(\s*\/(\^\\\/(?:api|s)\\\/[^\n]+)\/\s*\)\s*&&\s*([^\n{]+)/g,
  )) {
    const methods = extractMethodsFromExpr(m[2]);
    for (const p of regexSourceToNormalizedPaths(m[1])) {
      for (const method of methods) {
        routes.add(`${method} ${p}`);
      }
    }
  }

  extractVarBoundRoutes(code, routes);

  for (const m of code.matchAll(
    /if\s*\(\s*url\.startsWith\("(\/api\/[^"]+\/)"\)\s*\)\s*\{/g,
  )) {
    const prefix = m[1];
    const openIdx = m.index + m[0].lastIndexOf("{");
    const block = extractBalancedBlock(code, openIdx);
    for (const sub of block.matchAll(
      /const\s+(\w+)\s*=\s*tail\.match\(\/([^;\n]+)\/\)/g,
    )) {
      const varName = sub[1];
      const subPaths = regexSourceToNormalizedPaths(sub[2]).map((sp) =>
        normalizePath(prefix + sp.replace(/^\//, "")),
      );
      const subIfRe = new RegExp(
        `if\\s*\\(\\s*${varName}\\s*&&\\s*([^\\n{]+)`,
        "g",
      );
      for (const im of block.matchAll(subIfRe)) {
        for (const method of extractMethodsFromExpr(im[1])) {
          for (const p of subPaths) routes.add(`${method} ${p}`);
        }
      }
    }
  }

  return routes;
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

export function extractImplementedCodeRoutes(rootDir: string): Set<string> {
  const routes = new Set<string>();
  const httpDir = join(rootDir, "src/http");
  const httpFiles = readdirSync(httpDir)
    .filter((f) => f.endsWith(".ts"))
    .sort()
    .map((f) => `src/http/${f}`);
  const files = [...httpFiles, "src/share/routes.ts"];
  for (const rel of files) {
    const src = readFileSync(join(rootDir, rel), "utf-8");
    for (const route of extractRoutesFromCode(src)) {
      routes.add(route);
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
    .replace(
      "{file}",
      openApiPath === "/s/_/{file}" ? "styles.css" : "probe.txt",
    );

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
    writeFileSync(join(tmp, "styles.css"), "body{}\n", "utf-8");
    const store = new Store(join(tmp, "probe.db"));
    const authStore = new AuthStore(join(tmp, "tokens.json"));
    await authStore.load();
    const adminCreated = await authStore.addToken("admin-probe", "admin");
    const hostCreated = await authStore.addToken("peer-probe", "host");
    const sseManager = new SseManager();
    const ticketStore = new TicketStore();
    const linkSyncOwner = new LinkSyncOwner(store);
    const attachmentSecret = Buffer.alloc(32, 9);
    const agentDirectory = createLocalAgentDirectory({ agentIds: ["copilot"] });
    const taskOps = createLocalTaskOps({
      store,
      attachmentSecret,
      bashOutputLimit: 1024,
      agentIds: ["copilot"],
      broadcast: (event) => {
        sseManager.broadcast(event);
      },
    });
    const core = createCoreServices({
      ...createLocalTaskServices({
        store,
        taskOps,
        agentDirectory,
        broadcast: (event) => {
          sseManager.broadcast(event);
        },
      }),
      store,
      taskOps,
      sseManager,
      linkSyncOwner,
      publicDir: tmp,
      dataDir: tmp,
      agentDirectory,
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
          assert.ok(
            !isGenericUnmatched404,
            `OpenAPI route ${method} ${pathKey} fell through as unmatched 404 (status=${resp.status}, body=${resp.body})`,
          );
          if (method === "GET" && pathKey === "/s/_/{file}") {
            assert.equal(
              resp.status,
              200,
              "GET /s/_/{file} must hit the real share asset handler and serve styles.css",
            );
            assert.ok(resp.body.includes("body"));
          }
        }
      }

      // Full ClientOpId classification check against ops-adapter policy
      const OPS_REJECTED_OR_PEER_WRITE_ROUTES = new Set([
        "POST /api/v1/tokens",
        "POST /api/v1/sse-ticket",
        "POST /api/v1/tasks/{id}/attachments",
        "POST /api/v1/agents/{agentId}/probe",
        "POST /api/v1/link/entries",
      ]);
      for (const [pathKey, item] of Object.entries(paths)) {
        if (!pathKey.startsWith("/api/")) continue;
        for (const methodKey of ["post", "put", "patch", "delete"]) {
          const op = item[methodKey] as
            { parameters?: Array<{ $ref?: string }> } | undefined;
          if (!op) continue;
          const key = `${methodKey.toUpperCase()} ${pathKey}`;
          const hasClientOpId = (op.parameters ?? []).some(
            (p) => p.$ref === "#/components/parameters/ClientOpId",
          );
          const shouldHaveClientOpId =
            !OPS_REJECTED_OR_PEER_WRITE_ROUTES.has(key);
          assert.equal(
            hasClientOpId,
            shouldHaveClientOpId,
            `OpenAPI ${key} ClientOpId declaration mismatch (expected ${shouldHaveClientOpId})`,
          );
        }
      }

      // Live wire response checks against generated Zod schemas
      const openApiResp = await dispatchProbe(
        handler,
        "GET",
        "/api/v1/openapi.json",
      );
      assert.equal(openApiResp.status, 200);
      assert.equal(
        openApiResp.body.includes("./schemas/"),
        false,
        "GET /api/v1/openapi.json must bundle all external ./schemas/ $refs into components.schemas",
      );
      const bundledOpenApi = JSON.parse(openApiResp.body) as {
        openapi: string;
        paths: Record<string, unknown>;
        components: { schemas: Record<string, unknown> };
      };
      assert.equal(bundledOpenApi.openapi, "3.1.0");
      assert.ok(bundledOpenApi.paths["/api/v1/openapi.json"]);
      assert.ok(bundledOpenApi.components.schemas.TaskSummary);
      assert.ok(bundledOpenApi.components.schemas.EventFeedEntry);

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

      // Validate real broadcast SSE frames for SseMessageFrame & SseErrorFrame
      const broadcasted: unknown[] = [];
      const originalBroadcast = sseManager.broadcast.bind(sseManager);
      sseManager.broadcast = (ev) => {
        broadcasted.push(ev);
        originalBroadcast(ev);
      };
      const sseTask = store.createTask(
        "sse-probe-task",
        tmp,
        "user",
        "copilot",
      );
      const inboxMsgResp = await dispatchProbe(
        handler,
        "POST",
        "/api/v1/messages",
        {
          headers: { authorization: `Bearer ${adminCreated.token}` },
          body: JSON.stringify({
            from_ref: "cron:probe",
            to: `task:${sseTask.id}`,
            title: "Probe",
            body: "hello",
          }),
        },
      );
      assert.equal(
        inboxMsgResp.status,
        200,
        `expected 200 from POST /api/v1/messages, got ${inboxMsgResp.status}: ${inboxMsgResp.body}`,
      );
      const sseMsg = broadcasted.find(
        (ev) => (ev as { type?: string }).type === "message",
      );
      assert.ok(sseMsg, "expected live SseMessageFrame broadcast");
      assert.equal(SseMessageFrameSchema.safeParse(sseMsg).success, true);

      assert.equal(
        SseErrorFrameSchema.safeParse({
          type: "error",
          taskId,
          message: "Compact failed: boom",
        }).success,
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

  it("fails closed when a route is missing, stale, or injected in code without OpenAPI registration", () => {
    const withMissing = new Set(openApiRoutes);
    withMissing.delete("GET /api/v1/agents");
    const diff1 = diffRouteSets(implementedRoutes, withMissing);
    assert.deepEqual(diff1.missingFromOpenApi, ["GET /api/v1/agents"]);

    const withExtra = new Set(openApiRoutes);
    withExtra.add("GET /api/v1/nonexistent-route");
    const diff2 = diffRouteSets(implementedRoutes, withExtra);
    assert.deepEqual(diff2.extraInOpenApi, ["GET /api/v1/nonexistent-route"]);

    // Injecting an unregistered route in code is caught generically
    const injected = extractRoutesFromCode(`
      // POST /api/v1/comment-only-must-be-ignored
      if (url === "/api/v1/unregistered-injected" && req.method === "POST") {
        return true;
      }
      const m = url.match(/^\\/api\\/v1\\/widgets\\/([^/]+)\\/?$/);
      if (m && req.method === "DELETE") {
        return true;
      }
    `);
    assert.equal(
      injected.has("POST /api/v1/comment-only-must-be-ignored"),
      false,
      "comment-only route must never be extracted",
    );
    const diff3 = diffRouteSets(
      new Set([...implementedRoutes, ...injected]),
      openApiRoutes,
    );
    assert.deepEqual(diff3.missingFromOpenApi, [
      "DELETE /api/v1/widgets/:param",
      "POST /api/v1/unregistered-injected",
    ]);

    // Method-first order is also extracted and caught
    const methodFirstRoutes = extractRoutesFromCode(`
      const m = path.match(/^\\/api\\/v1\\/tasks\\/([^/]+)\\/hidden$/);
      if (req.method === "GET" && m) return true;
      if (req.method === "POST" && url === "/api/v1/method-first") return true;
    `);
    assert.deepEqual([...methodFirstRoutes].sort(), [
      "GET /api/v1/tasks/:param/hidden",
      "POST /api/v1/method-first",
    ]);

    // Unrecognized /api/ matcher without extractable HTTP method fails closed
    assert.throws(
      () =>
        extractRoutesFromCode(`
          const rogue = path.match(/^\\/api\\/v1\\/rogue$/);
          if (rogue) handleUnknownMethod(req);
        `),
      /Unrecognized route matcher/,
    );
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
