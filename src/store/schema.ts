import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { detectSchemaIncompatibility } from "../legacy-database.ts";
import { COLLABORATION_DELIVERY_STATUSES } from "../shared/delivery-status.ts";
import { WORKFLOW_STATUSES } from "../shared/workflow-status.ts";

export function assertSupportedSchema(
  db: Database.Database,
  dataDir: string,
): void {
  const incompatible = detectSchemaIncompatibility(db);
  if (incompatible) {
    throw new Error(
      `Pre-1.0 data directory detected (${incompatible}). Back up and delete the data directory before restarting: ${dataDir}`,
    );
  }
}

export function initializeSchema(db: Database.Database): void {
  const workflowValues = WORKFLOW_STATUSES.map((value) => `'${value}'`).join(
    ", ",
  );
  const deliveryValues = COLLABORATION_DELIVERY_STATUSES.map(
    (value) => `'${value}'`,
  ).join(", ");
  db.exec(`
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        cwd TEXT NOT NULL,
        title TEXT,
        workflow_status TEXT NOT NULL DEFAULT 'idle'
          CHECK (workflow_status IN (${workflowValues})),
        parent_id TEXT REFERENCES tasks(id),
        pending_compact_summary TEXT,
        model TEXT,
        mode TEXT,
        reasoning_effort TEXT,
        source TEXT NOT NULL DEFAULT 'auto',
        deleted_at INTEGER,
        created_at INTEGER NOT NULL DEFAULT 0,
        last_active_at INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS agent_sessions (
        agent_key TEXT NOT NULL,
        agent_session_id TEXT NOT NULL,
        task_id TEXT REFERENCES tasks(id) ON DELETE CASCADE,
        created_at INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (agent_key, agent_session_id)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_sessions_agent_task
        ON agent_sessions(agent_key, task_id)
        WHERE task_id IS NOT NULL;
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL REFERENCES tasks(id),
        seq INTEGER NOT NULL,
        type TEXT NOT NULL,
        data TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL DEFAULT 0,
        from_ref TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_events_task ON events(task_id, seq);
      CREATE TABLE IF NOT EXISTS remote_tasks (
        local_task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        remote_task_id TEXT NOT NULL,
        remote_role TEXT NOT NULL CHECK (remote_role IN ('parent', 'child')),
        remote_host TEXT NOT NULL,
        title TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS remote_tasks_one_parent
        ON remote_tasks(local_task_id)
        WHERE remote_role = 'parent';
      CREATE UNIQUE INDEX IF NOT EXISTS remote_tasks_one_child
        ON remote_tasks(remote_task_id)
        WHERE remote_role = 'child';
      CREATE TABLE IF NOT EXISTS push_subscriptions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        endpoint TEXT NOT NULL UNIQUE,
        auth TEXT NOT NULL,
        p256dh TEXT NOT NULL,
        created_at INTEGER NOT NULL DEFAULT 0
      );
    `);

  const duplicateEvent = db
    .prepare(
      `SELECT task_id, seq, COUNT(*) AS duplicate_rows
         FROM events
         GROUP BY task_id, seq
         HAVING COUNT(*) > 1
         ORDER BY task_id, seq
         LIMIT 5`,
    )
    .get() as
    { task_id: string; seq: number; duplicate_rows: number } | undefined;
  if (duplicateEvent) {
    throw new Error(
      `Duplicate event sequence detected: task_id=${duplicateEvent.task_id} seq=${duplicateEvent.seq} duplicate_rows=${duplicateEvent.duplicate_rows}. Resolve duplicate events before upgrading so the unique event address can be created.`,
    );
  }
  db.exec(
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_events_task_seq ON events(task_id, seq)",
  );

  // inbox_messages — pending unbound notifications. POST /api/v1/messages with
  // `to = "user"` lands here; consumeMessageTx transactionally moves the
  // content into an existing ACP-backed task's events and deletes the
  // row. Bound messages (to = task id) skip this table entirely and go
  // straight to `events`.
  db.exec(`
      CREATE TABLE IF NOT EXISTS inbox_messages (
        id              TEXT PRIMARY KEY,
        from_ref        TEXT NOT NULL,
        from_label      TEXT,
        to_ref          TEXT NOT NULL,
        deliver         TEXT NOT NULL DEFAULT 'push',
        dedup_key       TEXT,
        title           TEXT NOT NULL,
        body            TEXT NOT NULL,
        cwd             TEXT,
        created_at      INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_inbox_messages_created ON inbox_messages (created_at);
      CREATE INDEX IF NOT EXISTS idx_inbox_messages_dedup ON inbox_messages (to_ref, dedup_key);

      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        source_task_id TEXT NOT NULL,
        direct_target_task_id TEXT NOT NULL,
        source_actor TEXT NOT NULL CHECK (source_actor IN ('user', 'agent', 'system')),
        body TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_messages_source_created
        ON messages (source_task_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_messages_target_created
        ON messages (direct_target_task_id, created_at);

      CREATE TABLE IF NOT EXISTS message_projections (
        message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        role TEXT NOT NULL CHECK (role IN ('source', 'target')),
        created_at INTEGER NOT NULL,
        PRIMARY KEY (message_id, task_id)
      );
      CREATE INDEX IF NOT EXISTS idx_message_projections_task_created
        ON message_projections (task_id, created_at);

      CREATE TABLE IF NOT EXISTS deliveries (
        id TEXT PRIMARY KEY,
        message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
        recipient_task_id TEXT NOT NULL,
        idempotency_key TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL CHECK (status IN (${deliveryValues})),
        queued_at INTEGER NOT NULL,
        delivered_at INTEGER,
        failed_at INTEGER,
        failure_reason TEXT,
        source_remote_role TEXT CHECK (source_remote_role IN ('parent', 'child')),
        source_remote_host TEXT,
        source_entry_id TEXT,
        source_label TEXT,
        source_category TEXT CHECK (source_category IN ('message', 'report')),
        CHECK (
          (source_remote_role IS NULL AND source_remote_host IS NULL AND source_entry_id IS NULL AND source_category IS NULL)
          OR
          (source_remote_role IS NOT NULL AND source_remote_host IS NOT NULL AND source_entry_id IS NOT NULL AND source_category IS NOT NULL)
        )
      );
      CREATE INDEX IF NOT EXISTS idx_deliveries_recipient_status_queued
        ON deliveries (recipient_task_id, status, queued_at);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_deliveries_source_entry
        ON deliveries (source_remote_role, source_remote_host, source_entry_id)
        WHERE source_entry_id IS NOT NULL;

      CREATE TABLE IF NOT EXISTS outbox (
        pos INTEGER PRIMARY KEY,
        entry_id TEXT NOT NULL UNIQUE,
        remote_role TEXT NOT NULL CHECK (remote_role IN ('parent', 'child')),
        remote_host TEXT NOT NULL,
        prev INTEGER NOT NULL,
        category TEXT NOT NULL,
        data_json TEXT NOT NULL,
        delivery_id TEXT REFERENCES deliveries(id),
        created_at INTEGER NOT NULL
        CHECK (
          (category IN ('message', 'report') AND delivery_id IS NOT NULL)
          OR
          (category NOT IN ('message', 'report') AND delivery_id IS NULL)
        )
      );
      CREATE INDEX IF NOT EXISTS idx_outbox_link_pos
        ON outbox (remote_role, remote_host, pos);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_outbox_delivery
        ON outbox (delivery_id) WHERE delivery_id IS NOT NULL;

      CREATE TABLE IF NOT EXISTS outbox_cursors (
        remote_role TEXT NOT NULL CHECK (remote_role IN ('parent', 'child')),
        remote_host TEXT NOT NULL,
        applied_pos INTEGER NOT NULL DEFAULT 0,
        pushed_pos INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (remote_role, remote_host)
      );
    `);

  // recent_paths: LRU path list for /new menu
  db.exec(`
      CREATE TABLE IF NOT EXISTS recent_paths (
        cwd TEXT PRIMARY KEY,
        last_used_at INTEGER NOT NULL DEFAULT 0
      );
    `);

  db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_parent_title_live
        ON tasks (parent_id, title)
        WHERE deleted_at IS NULL AND title IS NOT NULL;
    `);

  // Secondary index for events queried by (task_id, type, created_at)
  // -- used by inbox/message consume queries.
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_events_type ON events(task_id, type, created_at)",
  );

  // shares — public read-only share links (share-plan §4.1).
  // State machine: preview (shared_at NULL) → active (shared_at set).
  // Revocation = hard-delete the row (no audit trail kept).
  // Multiple active siblings per task allowed (v4 multi-share).
  // Partial unique index enforces at most one un-activated preview per
  // task at any time.
  db.exec(`
      CREATE TABLE IF NOT EXISTS shares (
        token TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id),
        shared_at INTEGER,
        share_snapshot_seq INTEGER NOT NULL,
        ttl_hours INTEGER,
        display_name TEXT,
        owner_label TEXT,
        created_at INTEGER NOT NULL DEFAULT 0,
        last_accessed_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_shares_task ON shares(task_id, created_at DESC);
    `);

  db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS shares_one_active_preview
        ON shares(task_id)
        WHERE shared_at IS NULL;
    `);

  // attachments — server-managed file uploads bound to a task.
  // Lifecycle = task lifecycle: FK CASCADE removes the row when the
  // task row is deleted (hard-delete path). Tombstoned (soft-deleted)
  // tasks keep the row alive so the share viewer can still resolve
  // file references for active shares.
  //
  // upload_seq = MAX(events.seq) at upload time. The share proxy uses
  // `upload_seq <= shares.share_snapshot_seq` to refuse files uploaded
  // after the share was published, without growing a second seq axis.
  //
  // realpath is stored after fs.realpath so the bridge / permission
  // interceptor can compare paths without re-resolving symlinks on
  // every request.
  db.exec(`
      CREATE TABLE IF NOT EXISTS attachments (
        id           TEXT PRIMARY KEY,
        task_id   TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        kind         TEXT NOT NULL,
        name         TEXT NOT NULL,
        mime         TEXT NOT NULL,
        size         INTEGER NOT NULL,
        realpath     TEXT NOT NULL,
        upload_seq   INTEGER NOT NULL,
        width        INTEGER,
        height       INTEGER,
        created_at   INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_attachments_task ON attachments(task_id);
    `);

  // workspace — one row naming this database's Root. Root identity is a
  // fact of the database, not a constant: see `resolveRootIdentity`.
  db.exec(`
      CREATE TABLE IF NOT EXISTS workspace (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        root_task_id TEXT NOT NULL
      );
    `);

  // owner_prefs — key-value store for owner-scoped defaults (display_name,
  // last /by selection, etc). Single-user model = single owner scope.
  // Stored as plain key/value so we don't grow a new table per pref.
  db.exec(`
      CREATE TABLE IF NOT EXISTS owner_prefs (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL DEFAULT 0
      );
    `);

  // ops — bounded-TTL deduplication store for HTTP write idempotency.
  // Independent of task lifecycle (no foreign keys); expired only by TTL.
  db.exec(`
      CREATE TABLE IF NOT EXISTS ops (
        key TEXT PRIMARY KEY,
        fingerprint TEXT NOT NULL,
        status INTEGER,
        headers TEXT,
        body BLOB,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_ops_created_at ON ops(created_at);
    `);

  // Idempotent startup column addition for existing databases created before
  // remote_tasks.title existed (same precedent as DROP TABLE IF EXISTS client_ops).
  const remoteTasksColumns = db
    .prepare("PRAGMA table_info(remote_tasks)")
    .all() as Array<{ name: string }>;
  if (!remoteTasksColumns.some((col) => col.name === "title")) {
    db.exec("ALTER TABLE remote_tasks ADD COLUMN title TEXT");
  }
}

/**
 * Read this database's Root id, giving a fresh database one. The Root row
 * itself is created on first use, as before; only its id is decided here.
 */
export function resolveRootIdentity(db: Database.Database): {
  rootTaskId: string;
  hasExternalParents: boolean;
} {
  const stored = db
    .prepare(
      `SELECT root_task_id AS id,
                EXISTS(SELECT 1 FROM remote_tasks WHERE remote_role = 'parent') AS has_external_parents
         FROM workspace WHERE id = 1`,
    )
    .get() as { id: string; has_external_parents: number } | undefined;
  if (stored) {
    return {
      rootTaskId: stored.id,
      hasExternalParents: stored.has_external_parents === 1,
    };
  }
  const rootTaskId = randomUUID();
  db.prepare("INSERT INTO workspace (id, root_task_id) VALUES (1, ?)").run(
    rootTaskId,
  );
  return { rootTaskId, hasExternalParents: false };
}
