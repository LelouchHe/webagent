import type Database from "better-sqlite3";
import { canonicalCwd } from "../cwd-path.ts";
import type { MessageInput, MessageRow, SubscriptionRow } from "./types.ts";

export class InboxStore {
  private readonly db: Database.Database;

  constructor(db: Database.Database) {
    this.db = db;
  }

  // --- Push subscriptions ---

  saveSubscription(endpoint: string, auth: string, p256dh: string): void {
    this.db
      .prepare(
        `INSERT INTO push_subscriptions (endpoint, auth, p256dh, created_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(endpoint) DO UPDATE SET auth = excluded.auth, p256dh = excluded.p256dh`,
      )
      .run(endpoint, auth, p256dh, Date.now());
  }

  removeSubscription(endpoint: string): void {
    this.db
      .prepare("DELETE FROM push_subscriptions WHERE endpoint = ?")
      .run(endpoint);
  }

  getAllSubscriptions(): SubscriptionRow[] {
    return this.db
      .prepare("SELECT * FROM push_subscriptions")
      .all() as SubscriptionRow[];
  }

  // --- Recent paths ---

  touchRecentPath(cwd: string): void {
    // The key is the canonical directory string, so two spellings of one
    // directory (`/x` and `/x/`) can never occupy two LRU rows and render as
    // the same path twice in the `+` completion menu.
    this.db
      .prepare(
        `INSERT INTO recent_paths (cwd, last_used_at)
       VALUES (?, ?)
       ON CONFLICT(cwd) DO UPDATE SET last_used_at = excluded.last_used_at`,
      )
      .run(canonicalCwd(cwd), Date.now());
  }

  listRecentPaths(opts?: {
    limit?: number;
    ttlDays?: number;
  }): Array<{ cwd: string; last_used_at: number }> {
    const ttl = opts?.ttlDays ?? 0;
    if (ttl > 0) {
      this.db
        .prepare("DELETE FROM recent_paths WHERE last_used_at < ?")
        .run(Date.now() - ttl * 86_400_000);
    }
    const limit = opts?.limit;
    if (limit && limit > 0) {
      return this.db
        .prepare(
          "SELECT cwd, last_used_at FROM recent_paths ORDER BY last_used_at DESC LIMIT ?",
        )
        .all(limit) as Array<{ cwd: string; last_used_at: number }>;
    }
    return this.db
      .prepare(
        "SELECT cwd, last_used_at FROM recent_paths ORDER BY last_used_at DESC",
      )
      .all() as Array<{ cwd: string; last_used_at: number }>;
  }

  deleteRecentPath(cwd: string): void {
    this.db.prepare("DELETE FROM recent_paths WHERE cwd = ?").run(cwd);
  }

  // ===== inbox messages (pending unbound notifications) =====

  createMessage(input: MessageInput): void {
    this.db
      .prepare(
        `INSERT INTO inbox_messages
         (id, from_ref, from_label, to_ref, deliver, dedup_key, title, body, cwd, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.from_ref,
        input.from_label,
        input.to_ref,
        input.deliver,
        input.dedup_key,
        input.title,
        input.body,
        input.cwd,
        input.created_at,
      );
  }

  getMessage(id: string): MessageRow | undefined {
    return this.db
      .prepare("SELECT * FROM inbox_messages WHERE id = ?")
      .get(id) as MessageRow | undefined;
  }

  listUnprocessed(): MessageRow[] {
    return this.db
      .prepare("SELECT * FROM inbox_messages ORDER BY created_at DESC")
      .all() as MessageRow[];
  }

  countUnprocessed(): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS count FROM inbox_messages")
      .get() as { count: number };
    return row.count;
  }

  deleteMessage(id: string): number {
    const info = this.db
      .prepare("DELETE FROM inbox_messages WHERE id = ?")
      .run(id);
    return info.changes;
  }

  /**
   * Delete unprocessed messages whose created_at is older than the given
   * epoch-ms threshold. Returns the number of rows removed.
   */
  deleteOlderThan(thresholdMs: number): number {
    const info = this.db
      .prepare("DELETE FROM inbox_messages WHERE created_at < ?")
      .run(thresholdMs);
    return info.changes;
  }

  /** Find an existing unprocessed message matching (to_ref, dedup_key) for server-side supersede. */
  findBySupersede(
    to_ref: string,
    dedup_key: string | null,
  ): MessageRow | undefined {
    if (!dedup_key) return undefined;
    return this.db
      .prepare(
        "SELECT * FROM inbox_messages WHERE to_ref = ? AND dedup_key = ? LIMIT 1",
      )
      .get(to_ref, dedup_key) as MessageRow | undefined;
  }

  findConsumedMessageTask(messageId: string): string | undefined {
    const row = this.db
      .prepare(
        `SELECT task_id FROM events
         WHERE type = 'message'
           AND json_extract(data, '$.message_id') = ?
         LIMIT 1`,
      )
      .get(messageId) as { task_id: string } | undefined;
    return row?.task_id;
  }
}
