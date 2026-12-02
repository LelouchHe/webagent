import type Database from "better-sqlite3";
import type { ShareRow, ShareSummaryRow } from "./types.ts";

export class SharesStore {
  private readonly db: Database.Database;

  constructor(db: Database.Database) {
    this.db = db;
  }

  hasActiveShare(taskId: string): boolean {
    const row = this.db
      .prepare(
        "SELECT 1 AS present FROM shares WHERE task_id = ? AND shared_at IS NOT NULL LIMIT 1",
      )
      .get(taskId) as { present: number } | undefined;
    return row !== undefined;
  }

  /**
   * Insert a new preview row. Caller must have flushed buffered chunks
   * and computed snapshotSeq in the same synchronous tick (share-plan
   * §4.3 R1-c2). Returns the inserted row.
   *
   * May throw SQLITE_CONSTRAINT_UNIQUE on shares_one_active_preview;
   * callers handle via findActivePreviewByTask fallback (§4.3 R2-c2).
   */
  insertSharePreview(input: {
    token: string;
    taskId: string;
    snapshotSeq: number;
    ttlHours?: number | null;
    displayName?: string | null;
    ownerLabel?: string | null;
  }): ShareRow {
    this.db
      .prepare(
        `INSERT INTO shares (token, task_id, share_snapshot_seq, ttl_hours, display_name, owner_label, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.token,
        input.taskId,
        input.snapshotSeq,
        input.ttlHours ?? null,
        input.displayName ?? null,
        input.ownerLabel ?? null,
        Date.now(),
      );
    return this.getShareByToken(input.token)!;
  }

  /** SELECT the single un-activated preview for this task (partial unique). */
  findActivePreviewByTask(taskId: string): ShareRow | undefined {
    return this.db
      .prepare(
        `SELECT * FROM shares
       WHERE task_id = ? AND shared_at IS NULL
       ORDER BY created_at DESC LIMIT 1`,
      )
      .get(taskId) as ShareRow | undefined;
  }

  getShareByToken(token: string): ShareRow | undefined {
    return this.db
      .prepare("SELECT * FROM shares WHERE token = ?")
      .get(token) as ShareRow | undefined;
  }

  /**
   * Activate preview: shared_at NULL → now(). Returns true if row moved
   * (0 → 1 rows affected). False if preview already activated, revoked,
   * or token doesn't exist.
   */
  activateShare(
    token: string,
    opts?: { displayName?: string | null; ownerLabel?: string | null },
  ): boolean {
    const now = Date.now();
    let sql = "UPDATE shares SET shared_at = ?";
    const params: unknown[] = [now];
    if (opts && "displayName" in opts) {
      sql += ", display_name = ?";
      params.push(opts.displayName ?? null);
    }
    if (opts && "ownerLabel" in opts) {
      sql += ", owner_label = ?";
      params.push(opts.ownerLabel ?? null);
    }
    sql += " WHERE token = ? AND shared_at IS NULL";
    params.push(token);
    const info = this.db.prepare(sql).run(...params);
    return info.changes > 0;
  }

  /** Hard-delete a share row. Returns true if the row existed. */
  revokeShare(token: string): boolean {
    const info = this.db
      .prepare("DELETE FROM shares WHERE token = ?")
      .run(token);
    return info.changes > 0;
  }

  /** Update only owner_label (PATCH route). Caller validates the value first. */
  updateShareOwnerLabel(token: string, label: string | null): boolean {
    const info = this.db
      .prepare("UPDATE shares SET owner_label = ? WHERE token = ?")
      .run(label, token);
    return info.changes > 0;
  }

  /** Update only display_name (PATCH route). Caller validates the value first. */
  updateShareDisplayName(token: string, name: string | null): boolean {
    const info = this.db
      .prepare("UPDATE shares SET display_name = ? WHERE token = ?")
      .run(name, token);
    return info.changes > 0;
  }

  /** All share rows, globally visible (execution binding is not a read gate). */
  listOwnerShares(): ShareSummaryRow[] {
    return this.db
      .prepare(
        `SELECT
         s.token AS token,
         s.task_id AS task_id,
         t.title AS task_title,
         s.shared_at AS shared_at,
         s.created_at AS created_at,
         s.display_name AS display_name,
         s.owner_label AS owner_label,
         s.share_snapshot_seq AS share_snapshot_seq,
         s.ttl_hours AS ttl_hours,
         s.last_accessed_at AS last_accessed_at
       FROM shares s
       LEFT JOIN tasks t ON t.id = s.task_id
       ORDER BY s.created_at DESC`,
      )
      .all() as ShareSummaryRow[];
  }

  /**
   * One-time write of last_accessed_at (share-plan §4.1 R2 ENG-6a +
   * OPS-R2-1): only fire when currently NULL to avoid write amplification.
   * Returns true if the field was set by this call.
   */
  touchShareAccessed(token: string): boolean {
    const info = this.db
      .prepare(
        "UPDATE shares SET last_accessed_at = ? WHERE token = ? AND last_accessed_at IS NULL",
      )
      .run(Date.now(), token);
    return info.changes > 0;
  }

  /**
   * Lazy prune of preview rows older than 24h (share-plan §4.1).
   * `now` is injectable for tests. Activated rows (shared_at set) are
   * NEVER touched — only orphaned previews are GC'd.
   *
   * This sweep cannot orphan a tombstone in the ordinary flow: the delete path
   * drops every preview of a task before tombstoning it, so a tombstone keeps
   * at least one activated share row and reaping belongs to the revoke path
   * (reapTombstoneIfOrphaned), not here. The exception is a preview created
   * after the delete swept previews (a liveness check that raced the delete):
   * the reap no-ops while that row exists, this sweep later removes it, and the
   * tombstone stays until its owner revokes that token.
   */
  pruneStalePreviews(now: number = Date.now()): number {
    const cutoff = now - 24 * 60 * 60 * 1000;
    const info = this.db
      .prepare("DELETE FROM shares WHERE shared_at IS NULL AND created_at < ?")
      .run(cutoff);
    return info.changes;
  }

  // ===== owner_prefs =====

  getOwnerPref(key: string): string | undefined {
    const row = this.db
      .prepare("SELECT value FROM owner_prefs WHERE key = ?")
      .get(key) as { value: string } | undefined;
    return row?.value;
  }

  setOwnerPref(key: string, value: string): void {
    this.db
      .prepare(
        `INSERT INTO owner_prefs (key, value, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(key, value, Date.now());
  }

  clearOwnerPref(key: string): void {
    this.db.prepare("DELETE FROM owner_prefs WHERE key = ?").run(key);
  }
}
