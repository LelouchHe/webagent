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

  it("excludes link-sync transport reads, pushed_pos writes, and clearAgentCommands reads while keeping durable writes and ordinary reads", async () => {
    const dir = mkdtempSync(join(tmpdir(), "webagent-observer-link-"));
    const observerLog = join(dir, "observer.jsonl");
    const scriptPath = join(dir, "link-outbox.ts");
    writeFileSync(observerLog, "");
    const pkgPath = resolve("package.json");
    writeFileSync(
      scriptPath,
      `
import { createRequire } from "node:module";

const require = createRequire(${JSON.stringify(pkgPath)});
const Database = require("better-sqlite3");

const db = new Database(":memory:");
db.exec(\`
  CREATE TABLE outbox (pos INTEGER PRIMARY KEY, remote_role TEXT, remote_host TEXT, entry_id TEXT);
  CREATE TABLE outbox_cursors (remote_role TEXT, remote_host TEXT, applied_pos INTEGER, pushed_pos INTEGER, PRIMARY KEY (remote_role, remote_host));
  CREATE TABLE agent_sessions (task_id TEXT, created_at INTEGER);
\`);

function advanceOutboxPushCursor() {
  db.prepare("SELECT pos FROM outbox WHERE remote_role = ? AND remote_host = ? AND entry_id = ?").get("child", "owner", "e1");
  db.prepare("SELECT pushed_pos FROM outbox_cursors WHERE remote_role = ? AND remote_host = ?").get("child", "owner");
  db.prepare(\`INSERT INTO outbox_cursors
           (remote_role, remote_host, applied_pos, pushed_pos)
         VALUES (?, ?, 0, ?)
         ON CONFLICT (remote_role, remote_host)
         DO UPDATE SET pushed_pos = MAX(pushed_pos, excluded.pushed_pos)
         RETURNING pushed_pos\`).get("child", "owner", 1);
}

function clearAgentCommands() {
  db.prepare("SELECT * FROM agent_sessions WHERE task_id = ? ORDER BY created_at DESC LIMIT 1").get("t1");
}

function ordinaryBindingRead() {
  db.prepare("SELECT * FROM agent_sessions WHERE task_id = ? ORDER BY created_at DESC LIMIT 1").get("t1");
}

// Excluded: push cursor reads + write, and clearAgentCommands read.
advanceOutboxPushCursor();
clearAgentCommands();

// Kept: ordinary agent_sessions read, outbox insert, and applied_pos update.
ordinaryBindingRead();
db.prepare("INSERT INTO outbox (pos, remote_role, remote_host, entry_id) VALUES (?, ?, ?, ?)").run(1, "child", "owner", "e1");
db.prepare(\`INSERT INTO outbox_cursors (remote_role, remote_host, applied_pos, pushed_pos)
           VALUES (?, ?, ?, 0)
           ON CONFLICT (remote_role, remote_host)
           DO UPDATE SET applied_pos = excluded.applied_pos\`).run("child", "owner", 1);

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
      const writes = entries.filter((e) => e.kind === "write");

      assert.equal(
        reads.length,
        1,
        `expected only ordinaryBindingRead to be counted, got ${reads.length}`,
      );
      assert.equal(
        writes.length,
        2,
        `expected outbox insert + applied_pos update (excluding pushed_pos), got ${writes.length}`,
      );
      assert.ok(
        String(writes[0].sql).startsWith("INSERT INTO outbox ("),
        "outbox insert must remain recorded",
      );
      assert.ok(
        String(writes[1].sql).includes(
          "DO UPDATE SET applied_pos = excluded.applied_pos",
        ),
        "applied_pos update must remain recorded",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
