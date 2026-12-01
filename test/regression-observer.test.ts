import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

describe("regression observer SQL read/write classification", () => {
  it("counts unscoped SSE handshake inbox COUNT and records extra writes even on scoped streams", async () => {
    const dir = mkdtempSync(join(tmpdir(), "webagent-observer-ctrl-"));
    const observerLog = join(dir, "observer.jsonl");
    const scriptPath = join(dir, "probe.mjs");
    writeFileSync(observerLog, "");
    const pkgPath = resolve("package.json");
    writeFileSync(
      scriptPath,
      `
import http from "node:http";
import { createRequire } from "node:module";

const require = createRequire(${JSON.stringify(pkgPath)});
const Database = require("better-sqlite3");

const db = new Database(":memory:");
db.exec("CREATE TABLE inbox_messages (id TEXT PRIMARY KEY)");

function handleEventsStream(req, res) {
  db.prepare("SELECT COUNT(*) AS count FROM inbox_messages").get();
  if (req.url.includes("write=1")) {
    db.prepare("INSERT INTO inbox_messages (id) VALUES (?)").run("extra-write");
  }
  res.writeHead(200);
  res.end("ok");
}

const server = http.createServer((req, res) => {
  if (req.url.startsWith("/api/v1/events/stream")) {
    handleEventsStream(req, res);
    return;
  }
  res.writeHead(404);
  res.end();
});

await new Promise((r) => server.listen(0, "127.0.0.1", r));
const { port } = server.address();
const base = \`http://127.0.0.1:\${port}\`;

// 1. Unscoped browser handshake -> COUNT must be recorded as a read.
await fetch(\`\${base}/api/v1/events/stream?ticket=unscoped\`);
// 2. Scoped upstream relay admission -> COUNT must be excluded.
await fetch(\`\${base}/api/v1/events/stream?ticket=scoped\`, {
  headers: { "X-WebAgent-Parents": "task-1" },
});
// 3. Extra write inside a scoped stream request -> write must still be recorded.
await fetch(\`\${base}/api/v1/events/stream?ticket=scoped&write=1\`, {
  headers: { "X-WebAgent-Parents": "task-1" },
});

await new Promise((r) => server.close(r));
db.close();
`,
    );

    try {
      const observerUrl = pathToFileURL(
        resolve("test/regression/observer.ts"),
      ).href;
      await execFileAsync(
        process.execPath,
        ["--experimental-strip-types", "--import", observerUrl, scriptPath],
        {
          env: {
            ...process.env,
            WEBAGENT_REGRESSION_OBSERVER: observerLog,
            WEBAGENT_REGRESSION_SQL: "1",
          },
        },
      );

      const entries = readFileSync(observerLog, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>);

      const reads = entries.filter((e) => e.kind === "read");
      const writes = entries.filter(
        (e) =>
          e.kind === "write" &&
          typeof e.sql === "string" &&
          e.sql.startsWith("INSERT INTO inbox_messages"),
      );

      assert.equal(
        reads.length,
        1,
        `expected exactly 1 read (unscoped handshake counted, 2 scoped admissions excluded), got ${reads.length}`,
      );
      assert.equal(
        writes.length,
        1,
        "extra write inside scoped stream request must still be recorded",
      );
      assert.deepEqual(writes[0].args, ["extra-write"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
