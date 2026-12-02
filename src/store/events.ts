import type Database from "better-sqlite3";
import type { EventRow } from "./types.ts";

export interface EventsStoreDeps {
  recordCommittedEvent(row: EventRow): void;
}

export class EventsStore {
  private readonly db: Database.Database;
  private readonly deps: EventsStoreDeps;

  constructor(db: Database.Database, deps: EventsStoreDeps) {
    this.db = db;
    this.deps = deps;
  }

  saveEvent(
    taskId: string,
    type: string,
    data: Record<string, unknown> = {},
    opts?: { from_ref?: string },
  ): EventRow {
    return this.db.transaction(() => {
      const seq = (
        this.db
          .prepare(
            "SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM events WHERE task_id = ?",
          )
          .get(taskId) as { next: number }
      ).next;

      // Origin marker is required. Every writer must pass an explicit value;
      // missing/empty fails loudly so a forgotten retrofit can't silently
      // mis-bucket a row in production. Valid values:
      //   'user' | 'system' | 'agent' | 'msg:<id>'.
      const fromRef = opts?.from_ref;
      if (!fromRef) {
        throw new Error(
          `saveEvent: from_ref is required (type=${type} task=${taskId.slice(0, 8)}) — pass { from_ref: 'user' | 'system' | 'agent' | 'msg:<id>' }`,
        );
      }

      this.db
        .prepare(
          "INSERT INTO events (task_id, seq, type, data, from_ref, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run(taskId, seq, type, JSON.stringify(data), fromRef, Date.now());

      const row = this.db
        .prepare("SELECT * FROM events WHERE task_id = ? AND seq = ?")
        .get(taskId, seq) as EventRow;
      this.deps.recordCommittedEvent(row);
      return row;
    })();
  }

  getEvent(taskId: string, seq: number): EventRow | undefined {
    return this.db
      .prepare("SELECT * FROM events WHERE task_id = ? AND seq = ?")
      .get(taskId, seq) as EventRow | undefined;
  }

  /**
   * The title a task's `tool_call` recorded for one tool call id, or undefined.
   *
   * A `tool_call_update` may omit `title`, so a consumer that needs the tool's
   * identity (a tool-result image producer, for instance) reads the originating
   * call. Newest first: a re-issued call with the same id wins.
   */
  findToolCallTitle(taskId: string, id: string): string | undefined {
    const row = this.db
      .prepare(
        "SELECT json_extract(data, '$.title') AS title FROM events " +
          "WHERE task_id = ? AND type = 'tool_call' " +
          "AND json_extract(data, '$.id') = ? ORDER BY seq DESC LIMIT 1",
      )
      .get(taskId, id) as { title: unknown } | undefined;
    return typeof row?.title === "string" ? row.title : undefined;
  }

  getEvents(
    taskId: string,
    opts?: {
      excludeThinking?: boolean;
      afterSeq?: number;
      beforeSeq?: number;
      upToSeq?: number;
      limit?: number;
      direction?: "asc" | "desc";
      text?: string;
    },
  ): EventRow[] {
    const hasLimit = opts?.limit != null && opts.limit > 0;
    const conditions = ["task_id = ?"];
    const params: unknown[] = [taskId];
    if (opts?.afterSeq != null) {
      conditions.push("seq > ?");
      params.push(opts.afterSeq);
    }
    if (opts?.beforeSeq != null) {
      conditions.push("seq < ?");
      params.push(opts.beforeSeq);
    }
    if (opts?.upToSeq != null) {
      conditions.push("seq <= ?");
      params.push(opts.upToSeq);
    }
    if (opts?.excludeThinking) conditions.push("type != 'thinking'");
    if (opts?.text !== undefined) {
      conditions.push("data LIKE ? ESCAPE '\\'");
      params.push(`%${opts.text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
    }
    const where = conditions.join(" AND ");
    if (!hasLimit) {
      return this.db
        .prepare(`SELECT * FROM events WHERE ${where} ORDER BY seq`)
        .all(...params) as EventRow[];
    }
    params.push(opts.limit);
    const sql =
      opts.direction === "asc"
        ? `SELECT * FROM events WHERE ${where} ORDER BY seq ASC LIMIT ?`
        : `SELECT * FROM (SELECT * FROM events WHERE ${where} ORDER BY seq DESC LIMIT ?) ORDER BY seq`;
    return this.db.prepare(sql).all(...params) as EventRow[];
  }

  getEventCount(taskId: string, opts?: { excludeThinking?: boolean }): number {
    let query = "SELECT COUNT(*) as count FROM events WHERE task_id = ?";
    const params: unknown[] = [taskId];
    if (opts?.excludeThinking) {
      query += " AND type != 'thinking'";
    }
    return (this.db.prepare(query).get(...params) as { count: number }).count;
  }

  /** Highest seq of any stored event for this task (0 when empty). */
  getLastEventSeq(taskId: string): number {
    const row = this.db
      .prepare(
        "SELECT COALESCE(MAX(seq), 0) AS seq FROM events WHERE task_id = ?",
      )
      .get(taskId) as { seq: number };
    return row.seq;
  }

  /**
   * `created_at` of the latest persisted event per task, for the given task
   * ids. One grouped query against the `(task_id, seq)` index; tasks with no
   * events are simply absent from the result, so this never scans the event
   * log.
   */
  getLatestEventTimes(taskIds: readonly string[]): Map<string, number> {
    if (taskIds.length === 0) return new Map();
    const placeholders = taskIds.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        `SELECT e.task_id AS task_id, e.created_at AS created_at
         FROM events e
         JOIN (
           SELECT task_id, MAX(seq) AS max_seq
           FROM events
           WHERE task_id IN (${placeholders})
           GROUP BY task_id
         ) latest
           ON latest.task_id = e.task_id AND latest.max_seq = e.seq`,
      )
      .all(...taskIds) as Array<{ task_id: string; created_at: number }>;
    return new Map(rows.map((row) => [row.task_id, row.created_at]));
  }

  /** Check if the most recent agent turn lacks a completion or error terminal event. */
  hasInterruptedTurn(taskId: string): boolean {
    const row = this.db
      .prepare(
        `
      SELECT 1 FROM events
      WHERE task_id = ? AND type = 'user_message'
        AND seq > COALESCE(
          (
            SELECT MAX(seq) FROM events
            WHERE task_id = ? AND type IN ('prompt_done', 'error')
          ),
          0
        )
      LIMIT 1
    `,
      )
      .get(taskId, taskId);
    return Boolean(row);
  }
}
