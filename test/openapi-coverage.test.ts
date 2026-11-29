import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";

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

function extractRegexRoutesFromSource(src: string): string[] {
  const found: string[] = [];

  // Comment-declared routes: // METHOD /api/... or // METHOD /s/...
  for (const m of src.matchAll(
    /\/\/\s*(?:---?\s*)?(GET|POST|PUT|PATCH|DELETE)\s+(\/(?:api|s)\/\S+|\/api\/v1)\b/g,
  )) {
    found.push(
      `${m[1]} ${normalizePath(m[2].replace(/\s*---.*$/, "").replace(/,$/, ""))}`,
    );
  }

  // Exact path/url comparisons: (url|path) === "/api/..." && req.method === "METHOD"
  for (const m of src.matchAll(
    /(?:url|path)\s*===\s*"(\/api\/[^"]+)"\s*&&\s*req\.method\s*===\s*"(\w+)"/g,
  )) {
    found.push(`${m[2]} ${normalizePath(m[1])}`);
  }

  // StartsWith comparisons: url.startsWith("/api/...") && req.method === "METHOD"
  for (const m of src.matchAll(
    /url\.startsWith\("(\/api\/[^"]+)"\)\s*&&\s*req\.method\s*===\s*"(\w+)"/g,
  )) {
    const p = m[1];
    if (!p.endsWith("/")) {
      found.push(`${m[2]} ${normalizePath(p)}`);
    }
  }

  return found;
}

export function extractImplementedRoutes(rootDir: string): Set<string> {
  const routes = new Set<string>();

  const standardFiles = [
    "src/http/admin.ts",
    "src/http/events.ts",
    "src/http/tasks.ts",
    "src/http/task-writes.ts",
    "src/http/attachments.ts",
    "src/http/inbox.ts",
    "src/share/routes.ts",
  ];
  for (const rel of standardFiles) {
    const src = readFileSync(join(rootDir, rel), "utf-8");
    for (const route of extractRegexRoutesFromSource(src)) {
      routes.add(route);
    }
  }

  // Inbox dynamic tail routes under /api/v1/messages/
  const inboxSrc = readFileSync(join(rootDir, "src/http/inbox.ts"), "utf-8");
  if (inboxSrc.includes("handleConsumeMessage")) {
    routes.add("POST /api/v1/messages/:param/consume");
  }
  if (inboxSrc.includes('req.method === "DELETE"')) {
    routes.add("DELETE /api/v1/messages/:param");
  }
  if (inboxSrc.includes("deps.inbox.getById")) {
    routes.add("GET /api/v1/messages/:param");
  }

  // File routes: /api/v1/files/(info|list|content)
  const filesSrc = readFileSync(join(rootDir, "src/http/files.ts"), "utf-8");
  const filesMatch = filesSrc.match(
    /\\\/api\\\/v1\\\/files\\\/\(\w+(?:\|\w+)*\)/,
  );
  if (filesMatch) {
    const rawGroup = filesMatch[0].slice(filesMatch[0].indexOf("(") + 1, -1);
    for (const seg of rawGroup.split("|")) {
      routes.add(`GET /api/v1/files/${seg}`);
    }
  }

  // Share viewer routes under /s/
  const shareSrc = readFileSync(join(rootDir, "src/share/routes.ts"), "utf-8");
  if (shareSrc.includes("handleViewerAsset")) {
    routes.add("GET /s/_/:param");
  }
  if (shareSrc.includes("handleViewerImage")) {
    routes.add("GET /s/:param/attachments/:param");
  }
  if (shareSrc.includes("handleViewerHtml")) {
    routes.add("GET /s/:param");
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

describe("OpenAPI bidirectional route coverage", () => {
  const openApiPath = join(ROOT, "contracts/openapi.json");
  const openApiSpec = JSON.parse(readFileSync(openApiPath, "utf-8")) as Record<
    string,
    unknown
  >;
  const openApiRoutes = extractOpenApiRoutes(openApiSpec);
  const implementedRoutes = extractImplementedRoutes(ROOT);

  it("covers all implemented HTTP routes and contains no stale routes", () => {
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

  it("resolves every $ref in openapi.json and contracts/schemas/*.json", () => {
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

    const filesToCheck = [
      openApiPath,
      join(ROOT, "contracts/schemas/common.json"),
      join(ROOT, "contracts/schemas/sync.json"),
      join(ROOT, "contracts/schemas/tasks.json"),
      join(ROOT, "contracts/schemas/inbox.json"),
      join(ROOT, "contracts/schemas/share.json"),
      join(ROOT, "contracts/schemas/system.json"),
    ];

    for (const filePath of filesToCheck) {
      const doc = loadJson(filePath);
      const refs: string[] = [];
      collectRefs(doc, refs);
      for (const ref of refs) {
        const [relFile, fragment] = ref.split("#");
        const targetPath = relFile
          ? resolve(dirname(filePath), relFile)
          : filePath;
        const targetDoc = loadJson(targetPath);
        assert.ok(
          ref.includes("#") && fragment.startsWith("/$defs/"),
          `Expected $ref to point to /$defs/<Name>, got "${ref}" in ${filePath}`,
        );
        const defName = fragment.slice("/$defs/".length);
        const defs = targetDoc.$defs as Record<string, unknown> | undefined;
        assert.ok(
          defs && Object.prototype.hasOwnProperty.call(defs, defName),
          `Unresolved $ref "${ref}" from ${filePath}`,
        );
      }
    }
  });
});
