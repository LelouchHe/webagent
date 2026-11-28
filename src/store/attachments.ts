import type Database from "better-sqlite3";
import type { AttachmentInput, AttachmentRow } from "./types.ts";

export class AttachmentsStore {
  private readonly db: Database.Database;

  constructor(db: Database.Database) {
    this.db = db;
  }

  /**
   * Insert a new attachment row. upload_seq is computed as
   * `COALESCE(MAX(events.seq), 0)` for the task at insert time. Callers
   * must have already written the file under
   * <data_dir>/tasks/<sid>/attachments/<id>.<ext> and resolved its
   * realpath. The row is bound by FK CASCADE to its task.
   */
  insertAttachment(input: AttachmentInput): AttachmentRow {
    const seqRow = this.db
      .prepare(
        "SELECT COALESCE(MAX(seq), 0) AS s FROM events WHERE task_id = ?",
      )
      .get(input.taskId) as { s: number };
    const uploadSeq = seqRow.s;
    this.db
      .prepare(
        `INSERT INTO attachments
           (id, task_id, kind, name, mime, size, realpath, upload_seq, width, height, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.taskId,
        input.kind,
        input.name,
        input.mime,
        input.size,
        input.realpath,
        uploadSeq,
        input.width ?? null,
        input.height ?? null,
        Date.now(),
      );
    return this.db
      .prepare("SELECT * FROM attachments WHERE id = ?")
      .get(input.id) as AttachmentRow;
  }

  /** Look up an attachment row by (task_id, id). */
  /** How many attachments of one kind a task already has (default naming). */
  countAttachments(taskId: string, kind: string): number {
    const row = this.db
      .prepare(
        "SELECT COUNT(*) AS n FROM attachments WHERE task_id = ? AND kind = ?",
      )
      .get(taskId, kind) as { n: number };
    return row.n;
  }

  /**
   * Attachments of one kind whose stored size matches, newest first.
   *
   * A tool-result producer that must not store the same bytes twice narrows a
   * content-hash scan this way: only equal-size files can be duplicates, so the
   * scan reads a handful of files instead of every attachment of the task.
   */
  listAttachmentsBySize(
    taskId: string,
    kind: string,
    size: number,
  ): AttachmentRow[] {
    return this.db
      .prepare(
        "SELECT * FROM attachments WHERE task_id = ? AND kind = ? AND size = ? ORDER BY created_at DESC",
      )
      .all(taskId, kind, size) as AttachmentRow[];
  }

  getAttachment(taskId: string, id: string): AttachmentRow | undefined {
    return this.db
      .prepare("SELECT * FROM attachments WHERE task_id = ? AND id = ?")
      .get(taskId, id) as AttachmentRow | undefined;
  }

  /**
   * For the permission interceptor: list all attachment realpaths for a
   * task so we can compare against `toolCall.locations[].path` after
   * realpath-ing each side. The set is small (≤ a few hundred per
   * task) so we hand back an in-memory array.
   */
  listAttachmentRealpaths(taskId: string): string[] {
    const rows = this.db
      .prepare("SELECT realpath FROM attachments WHERE task_id = ?")
      .all(taskId) as { realpath: string }[];
    return rows.map((r) => r.realpath);
  }

  /**
   * For the egress label-rewrite (CLAUDE.md "Attachment label egress
   * rewrite"): list each attachment's id, user-supplied name, and
   * realpath for a task. Caller (task-manager label cache)
   * derives the label string `<name> [#<id4>]`. Pure DB read; no
   * realpath syscalls (the stored realpath is already resolved at
   * upload time).
   */
  listAttachmentLabels(
    taskId: string,
  ): Array<{ id: string; name: string; realpath: string }> {
    const rows = this.db
      .prepare("SELECT id, name, realpath FROM attachments WHERE task_id = ?")
      .all(taskId) as Array<{ id: string; name: string; realpath: string }>;
    return rows;
  }

  /**
   * For the share viewer / GET serve path: look up an attachment by the
   * filename portion of its URL (`<id>.<ext>`). The id is the uuid prefix
   * of the file segment.
   */
  getAttachmentByFile(taskId: string, file: string): AttachmentRow | undefined {
    const dot = file.indexOf(".");
    const id = dot === -1 ? file : file.slice(0, dot);
    return this.getAttachment(taskId, id);
  }
}
