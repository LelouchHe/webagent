import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import Database from "better-sqlite3";

import { Store } from "../src/store/index.ts";
import {
  detectLegacyDatabase,
  LegacyDatabaseError,
} from "../src/legacy-database.ts";

function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function makeLegacyDb(
  dir: string,
  agentKey: string,
  rootId: string | null,
  options: { namedRoot?: boolean } = {},
): string {
  const dbPath = join(dir, "webagent.db");
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE tasks (
      id TEXT PRIMARY KEY,
      cwd TEXT NOT NULL,
      title TEXT,
      parent_id TEXT,
      deleted_at INTEGER
    );
    CREATE TABLE agent_sessions (
      agent_key TEXT NOT NULL,
      agent_session_id TEXT NOT NULL,
      task_id TEXT,
      created_at INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (agent_key, agent_session_id)
    );
  `);
  if (rootId !== null) {
    db.prepare(
      "INSERT INTO tasks (id, cwd, title, parent_id, deleted_at) VALUES (?, ?, ?, NULL, NULL)",
    ).run(rootId, "/tmp/legacy", "root");
  }
  db.prepare(
    "INSERT INTO tasks (id, cwd, title, parent_id, deleted_at) VALUES (?, ?, ?, ?, NULL)",
  ).run("legacy-child", "/tmp/legacy", "child", rootId);
  db.prepare(
    "INSERT INTO agent_sessions (agent_key, agent_session_id, task_id, created_at) VALUES (?, ?, ?, ?)",
  ).run(agentKey, "legacy-session", rootId ?? "legacy-child", Date.now());
  if (options.namedRoot && rootId !== null) {
    db.exec(
      "CREATE TABLE workspace (id INTEGER PRIMARY KEY CHECK (id = 1), root_task_id TEXT NOT NULL)",
    );
    db.prepare("INSERT INTO workspace (id, root_task_id) VALUES (1, ?)").run(
      rootId,
    );
  }
  db.close();
  return dbPath;
}

function makeOldRemoteTasksDb(dir: string): string {
  const store = new Store(dir);
  store.ensureRootTask("/tmp/root");
  store.close();
  const dbPath = join(dir, "webagent.db");
  const db = new Database(dbPath);
  db.pragma("foreign_keys = OFF");
  db.exec(`
    DROP TABLE remote_tasks;
    CREATE TABLE remote_tasks (
      local_task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      remote_task_id TEXT NOT NULL,
      remote_role TEXT NOT NULL CHECK (remote_role IN ('parent', 'child')),
      remote_host TEXT,
      CHECK (
        (remote_role = 'child' AND remote_host IS NOT NULL)
        OR
        (remote_role = 'parent' AND remote_host IS NULL)
      )
    );
  `);
  db.close();
  return dbPath;
}

function makeOldOutboxDb(
  dir: string,
  shape: "3-category" | "4-category" = "3-category",
): string {
  const store = new Store(dir);
  store.ensureRootTask("/tmp/root");
  store.close();
  const dbPath = join(dir, "webagent.db");
  const db = new Database(dbPath);
  const categories =
    shape === "3-category"
      ? `'message', 'report', 'receipt'`
      : `'message', 'report', 'receipt', 'notice'`;
  const nonDelivery =
    shape === "3-category"
      ? `category = 'receipt'`
      : `category IN ('receipt', 'notice')`;
  db.exec(`
    DROP TABLE outbox;
    CREATE TABLE outbox (
      pos INTEGER PRIMARY KEY,
      entry_id TEXT NOT NULL UNIQUE,
      remote_role TEXT NOT NULL CHECK (remote_role IN ('parent', 'child')),
      remote_host TEXT NOT NULL,
      prev INTEGER NOT NULL,
      category TEXT NOT NULL CHECK (category IN (${categories})),
      data_json TEXT NOT NULL,
      delivery_id TEXT REFERENCES deliveries(id),
      created_at INTEGER NOT NULL
      CHECK (
        (category IN ('message', 'report') AND delivery_id IS NOT NULL)
        OR
        (${nonDelivery} AND delivery_id IS NULL)
      )
    );
  `);
  db.close();
  return dbPath;
}

describe("legacy database refusal", () => {
  it("detects tasks without a Root and command-path agent keys", () => {
    const dir = mkdtempSync(join(tmpdir(), "webagent-legacy-detect-"));
    try {
      const dbPath = makeLegacyDb(dir, "/opt/homebrew/bin/pi", null);
      const db = new Database(dbPath, { readonly: true });
      try {
        const report = detectLegacyDatabase(db);
        assert.ok(report);
        assert.equal(report.taskCount, 1);
        assert.equal(report.hasRoot, false);
        assert.deepEqual(report.pathLikeAgentKeys, ["/opt/homebrew/bin/pi"]);
      } finally {
        db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses before any write and leaves the DB bytes unchanged", () => {
    const dir = mkdtempSync(join(tmpdir(), "webagent-legacy-refuse-"));
    try {
      const dbPath = makeLegacyDb(dir, "/opt/homebrew/bin/pi", null);
      const beforeHash = sha256(dbPath);
      const beforeFiles = readdirSync(dir).sort();

      assert.throws(
        () => new Store(dir),
        (error: unknown) => {
          assert.ok(error instanceof LegacyDatabaseError);
          assert.match(error.message, /older WebAgent/);
          // The message tells the operator what to do, not which signal fired.
          assert.doesNotMatch(error.message, /Root|agent key/);
          assert.equal(error.report.hasRoot, false);
          assert.match(error.message, /back up/i);
          assert.match(error.message, /remove webagent\.db/);
          assert.doesNotMatch(error.message, /migrate/);
          return true;
        },
      );

      assert.equal(sha256(dbPath), beforeHash);
      assert.deepEqual(readdirSync(dir).sort(), beforeFiles);
      assert.equal(existsSync(`${dbPath}-wal`), false);
      assert.equal(existsSync(`${dbPath}-shm`), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses a pre-UUID database whose Root has the literal id", () => {
    const dir = mkdtempSync(join(tmpdir(), "webagent-legacy-literal-"));
    try {
      // Nothing names this Root: the database predates `workspace`, so it is
      // a breaking change that needs a reset, not a migration.
      const dbPath = makeLegacyDb(dir, "pi", "root");
      const db = new Database(dbPath, { readonly: true });
      try {
        const report = detectLegacyDatabase(db);
        assert.ok(report);
        assert.equal(report.taskCount, 2);
        assert.equal(report.hasRoot, false);
        assert.deepEqual(report.pathLikeAgentKeys, []);
      } finally {
        db.close();
      }
      const beforeHash = sha256(dbPath);
      assert.throws(() => new Store(dir), /older WebAgent/);
      assert.equal(sha256(dbPath), beforeHash);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses command-path keys even when a Root exists", () => {
    const dir = mkdtempSync(join(tmpdir(), "webagent-legacy-key-"));
    try {
      const dbPath = makeLegacyDb(
        dir,
        "claude-agent-acp --profile work",
        "named-root",
        { namedRoot: true },
      );
      const db = new Database(dbPath, { readonly: true });
      try {
        const report = detectLegacyDatabase(db);
        assert.ok(report);
        assert.equal(report.taskCount, 2);
        assert.equal(report.hasRoot, true);
        assert.deepEqual(report.pathLikeAgentKeys, [
          "claude-agent-acp --profile work",
        ]);
      } finally {
        db.close();
      }
      const beforeHash = sha256(dbPath);
      assert.throws(() => new Store(dir), /older WebAgent/);
      assert.equal(sha256(dbPath), beforeHash);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses the old remote_tasks constraint even with no remote rows", () => {
    const dir = mkdtempSync(join(tmpdir(), "webagent-legacy-link-"));
    try {
      const dbPath = makeOldRemoteTasksDb(dir);
      const beforeHash = sha256(dbPath);
      const db = new Database(dbPath, { readonly: true });
      try {
        const report = detectLegacyDatabase(db);
        assert.ok(report);
        assert.equal(report.outdatedRemoteTasks, true);
      } finally {
        db.close();
      }
      assert.throws(
        () => new Store(dir),
        (error: unknown) => {
          assert.ok(error instanceof LegacyDatabaseError);
          assert.match(error.message, /remote_tasks link schema/);
          assert.match(error.message, /nothing in it was changed/);
          return true;
        },
      );
      assert.equal(sha256(dbPath), beforeHash);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses the old 3-category outbox CHECK even with an empty outbox and leaves bytes unchanged", () => {
    const dir = mkdtempSync(join(tmpdir(), "webagent-legacy-outbox-"));
    try {
      const dbPath = makeOldOutboxDb(dir);
      const beforeHash = sha256(dbPath);
      const db = new Database(dbPath, { readonly: true });
      try {
        const report = detectLegacyDatabase(db);
        assert.ok(report);
        assert.equal(report.outdatedOutbox, true);
      } finally {
        db.close();
      }
      assert.throws(
        () => new Store(dir),
        (error: unknown) => {
          assert.ok(error instanceof LegacyDatabaseError);
          assert.match(error.message, /outbox schema/);
          assert.match(error.message, /nothing in it was changed/);
          return true;
        },
      );
      assert.equal(sha256(dbPath), beforeHash);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses the old 4-category outbox CHECK (with notice enum) and leaves bytes unchanged", () => {
    const dir = mkdtempSync(join(tmpdir(), "webagent-legacy-outbox4-"));
    try {
      const dbPath = makeOldOutboxDb(dir, "4-category");
      const beforeHash = sha256(dbPath);
      const db = new Database(dbPath, { readonly: true });
      try {
        const report = detectLegacyDatabase(db);
        assert.ok(report);
        assert.equal(report.outdatedOutbox, true);
      } finally {
        db.close();
      }
      assert.throws(
        () => new Store(dir),
        (error: unknown) => {
          assert.ok(error instanceof LegacyDatabaseError);
          assert.match(error.message, /outbox schema/);
          return true;
        },
      );
      assert.equal(sha256(dbPath), beforeHash);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("accepts a migrated DB, including tasks owned by a removed agent", () => {
    const dir = mkdtempSync(join(tmpdir(), "webagent-legacy-accept-"));
    try {
      const store = new Store(dir);
      const rootTaskId = store.ensureRootTask("/tmp/root").id;
      store.createTask("live-task", "/tmp/live", "auto", "pi", "session-live");
      store.close();

      // A task legitimately owned by an agent no longer in config must not
      // look like the pre-multi-agent shape.
      const retired = new Store(dir);
      retired.createTask(
        "retired-task",
        "/tmp/retired",
        "auto",
        "retired-agent",
        "session-old",
      );
      retired.close();

      const reopened = new Store(dir);
      // Reads are global: a task whose agent left the configuration stays
      // visible, and so does the unbound Root.
      assert.deepEqual(
        reopened
          .listTasks()
          .map((task) => task.id)
          .sort(),
        ["live-task", "retired-task", reopened.rootTaskId].sort(),
      );
      assert.equal(reopened.rootTaskId, rootTaskId);
      reopened.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("accepts ordinary root-prefixed task ids", () => {
    const dir = mkdtempSync(join(tmpdir(), "webagent-legacy-prefix-"));
    try {
      const store = new Store(dir);
      const rootTaskId = store.ensureRootTask("/tmp/root").id;
      store.attachAgentSession(rootTaskId, "test-agent", "root-session");
      store.createTask("root-forged", "/tmp/forged", "auto", "pi");
      store.createTask("root-2f3a9c", "/tmp/short", "auto", "pi");
      store.close();

      const reopened = new Store(dir);
      assert.equal(reopened.getTask("root-forged")?.id, "root-forged");
      assert.equal(reopened.getTask("root-2f3a9c")?.id, "root-2f3a9c");
      assert.equal(reopened.getTask(rootTaskId)?.id, rootTaskId);
      reopened.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("accepts a fresh database directory", () => {
    const dir = mkdtempSync(join(tmpdir(), "webagent-legacy-fresh-"));
    try {
      const store = new Store(dir);
      assert.equal(store.ensureRootTask("/tmp/root").id, store.rootTaskId);
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
