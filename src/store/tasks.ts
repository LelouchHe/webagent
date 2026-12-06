import type Database from "better-sqlite3";
import { canonicalCwd } from "../cwd-path.ts";
import type { ExecutionBinding } from "../execution-authority.ts";
import { canonicalModelIdentity } from "../model-identity.ts";
import { formatTaskPath } from "../shared/task-reference.ts";
import type { WorkflowStatus } from "../shared/workflow-status.ts";
import {
  emptyExecutionSlot,
  type AgentSessionRow,
  type AgentSessionView,
  type EventRow,
  type PendingCompactSummary,
  type TaskRow,
} from "./types.ts";

/** Namespace WebAgent reserves for the per-task empty execution slot. */
const EMPTY_EXECUTION_PREFIX = "no-execution:";

/**
 * Reject an ACP session id that lands in the reserved namespace without being
 * this task's own slot. Refusing at the write boundary is what makes the exact
 * classification sound: a real session can never be stored in a shape that the
 * reader would have to guess about.
 */
function assertStorableExecutionId(
  taskId: string,
  agentSessionId: string,
): void {
  if (agentSessionId === emptyExecutionSlot(taskId)) return;
  if (agentSessionId.startsWith(EMPTY_EXECUTION_PREFIX)) {
    throw new Error(
      `Refused ACP session id "${agentSessionId}" for task ${taskId}: ` +
        `it is in WebAgent's reserved empty-execution namespace`,
    );
  }
}

export interface TasksStoreDeps {
  getRootTaskId(): string;
  isRootTaskId(taskId: string): boolean;
  writeBindings<T>(fn: () => T): T;
  collectBindingChange(taskId: string, before: ExecutionBinding | null): void;
  recordCommittedEvent(row: EventRow): void;
  failOutstandingDeliveriesForDeletedTask(taskId: string): string[];
}

export class TasksStore {
  private readonly db: Database.Database;
  private readonly deps: TasksStoreDeps;

  constructor(db: Database.Database, deps: TasksStoreDeps) {
    this.db = db;
    this.deps = deps;
  }

  /** Insert the one parentless Root row. Callers provide the transaction. */
  insertRootRow(cwd: string): void {
    const now = Date.now();
    this.db
      .prepare(
        "INSERT INTO tasks (id, cwd, source, parent_id, title, created_at, last_active_at) VALUES (?, ?, 'root', NULL, 'root', ?, ?)",
      )
      .run(this.deps.getRootTaskId(), canonicalCwd(cwd), now, now);
  }

  /**
   * Ensure the workspace's single literal Root anchor exists and stays an
   * anchor: id `root`, no parent, title `root` unless the user renamed it.
   * No ACP execution is created here; ownership is bound lazily.
   */
  ensureRootTask(cwd: string): TaskRow {
    return this.db.transaction(() => {
      const rootTaskId = this.deps.getRootTaskId();
      if (!this.getTaskIncludingDeleted(rootTaskId)) {
        this.insertRootRow(cwd);
      } else {
        this.db
          .prepare("UPDATE tasks SET parent_id = NULL WHERE id = ?")
          .run(rootTaskId);
        this.db
          .prepare(
            "UPDATE tasks SET title = 'root' WHERE id = ? AND title IS NULL",
          )
          .run(rootTaskId);
      }
      return this.getTaskIncludingDeleted(rootTaskId)!;
    })();
  }

  createTask(
    id: string,
    cwd: string,
    source: string = "auto",
    agentId: string,
    agentSessionId: string = id,
    parentId: string | null = null,
    opts: {
      title?: string;
      workflowStatus?: WorkflowStatus;
    } = {},
  ): TaskRow {
    if (this.deps.isRootTaskId(id)) {
      throw new Error(
        `Reserved Root id cannot be created as an ordinary task: ${id}`,
      );
    }
    return this.deps.writeBindings(() => {
      const rootTaskId = this.deps.getRootTaskId();
      // The invariant is enforced by the single write path: a database that
      // has an ordinary task always has its Root, even for direct drivers that
      // never called ensureRootTask().
      if (!this.getTaskIncludingDeleted(rootTaskId)) {
        this.insertRootRow(cwd);
      }
      // At creation time Root is the only parentless row; omitted/null means
      // "attach to Root". Deleting a parent may later detach a survivor whose
      // destination collides (see reparentChildrenToRoot).
      const resolvedParentId = parentId ?? rootTaskId;
      const now = Date.now();
      this.db
        .prepare(
          `INSERT INTO tasks
           (id, cwd, source, parent_id, title, workflow_status, created_at, last_active_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          canonicalCwd(cwd),
          source,
          resolvedParentId,
          opts.title ?? id,
          opts.workflowStatus ?? "idle",
          now,
          now,
        );
      this.insertBindingRow(id, agentId, agentSessionId);
      this.deps.collectBindingChange(id, null);
      return this.db
        .prepare("SELECT * FROM tasks WHERE id = ?")
        .get(id) as TaskRow;
    });
  }

  /**
   * Live tasks, globally visible by default.
   *
   * An unbound live Root is part of the result: it is a real task whose next
   * use materializes an execution, so the read must not depend on a binding
   * row existing. `agentId` narrows the result to tasks whose current binding
   * names that agent.
   *
   * The range follows the HTTP list: omitted or `false` is the active tree,
   * `true` is archived trees. There is no combined read; a caller that needs
   * every live task concatenates the two reads.
   */
  listTasks(opts?: {
    source?: string;
    agentId?: string;
    /** `false`/omitted: active tree. `true`: archived trees. */
    archived?: boolean;
  }): TaskRow[] {
    const conditions = ["s.deleted_at IS NULL"];
    const params: unknown[] = [];
    if (opts?.source) {
      conditions.push("s.source = ?");
      params.push(opts.source);
    }
    if (opts?.agentId !== undefined) {
      conditions.push(
        "EXISTS (SELECT 1 FROM agent_sessions a WHERE a.task_id = s.id AND a.agent_key = ?)",
      );
      params.push(opts.agentId);
    }
    const rows = this.db
      .prepare(
        `SELECT s.*,
           (SELECT r.remote_task_id
            FROM remote_tasks r
            WHERE r.local_task_id = s.id
              AND r.remote_role = 'parent'
            LIMIT 1) AS remote_parent_id,
           EXISTS (
             SELECT 1 FROM events e
             WHERE e.task_id = s.id AND e.type = 'user_message'
           ) OR EXISTS (
             SELECT 1 FROM messages m
             WHERE m.source_actor = 'user'
               AND (m.source_task_id = s.id OR m.direct_target_task_id = s.id)
           ) AS has_user_input
         FROM tasks s
         WHERE ${conditions.join(" AND ")}
         ORDER BY COALESCE(s.last_active_at, s.created_at) DESC`,
      )
      .all(...params) as TaskRow[];
    const archived = opts?.archived === true;
    const archivedIds = this.listArchivedTaskIds();
    return rows.filter((task) =>
      archived ? archivedIds.has(task.id) : !archivedIds.has(task.id),
    );
  }

  /**
   * Ids of every live task in an archived tree: a parentless non-Root task and
   * its whole subtree. Nothing marks an archived tree; the structure is the
   * fact, so this recursive walk is the only definition.
   */
  listArchivedTaskIds(): Set<string> {
    const rows = this.db
      .prepare(
        `WITH RECURSIVE archived(id) AS (
           SELECT id FROM tasks
           WHERE deleted_at IS NULL AND parent_id IS NULL AND id != ?
           UNION
           SELECT t.id FROM tasks t
           JOIN archived a ON t.parent_id = a.id
           WHERE t.deleted_at IS NULL
         )
         SELECT id FROM archived`,
      )
      .all(this.deps.getRootTaskId()) as Array<{ id: string }>;
    return new Set(rows.map((row) => row.id));
  }

  /** Returns live tasks only. Soft-deleted (tombstone) rows are hidden. */
  getTask(id: string): TaskRow | undefined {
    return this.db
      .prepare(
        `SELECT s.*,
                (SELECT r.remote_task_id
                 FROM remote_tasks r
                 WHERE r.local_task_id = s.id
                   AND r.remote_role = 'parent'
                 LIMIT 1) AS remote_parent_id
         FROM tasks s WHERE s.id = ? AND s.deleted_at IS NULL`,
      )
      .get(id) as TaskRow | undefined;
  }

  /**
   * A live task another task may attach a child to. The shared Root anchor is
   * accepted even before it is bound (a live row is enough). Tombstoned rows
   * are rejected. Whether the child may run under the parent's binding agent
   * is a routing decision, made by the caller that knows the target agent.
   */
  getParentTask(id: string): TaskRow | undefined {
    const task = this.getTaskIncludingDeleted(id);
    if (task?.deleted_at !== null) return undefined;
    return task;
  }

  /**
   * The read-only session view a single bridge is allowed to use. Everything
   * it reports is filtered by, or validated against, that bridge's agent.
   */
  sessionView(agentId: string): AgentSessionView {
    return {
      agentId,
      getTaskId: (agentSessionId) => this.getTaskId(agentId, agentSessionId),
      getAgentSessionId: (taskId) =>
        this.getAgentSessionBindingFor(taskId, agentId)?.agent_session_id,
    };
  }

  /**
   * The current execution's session id. The task → binding direction is
   * globally unique, so no agent dimension is needed here; a caller that
   * projects it for one bridge must use that bridge's session view instead.
   */
  getAgentSessionId(taskId: string): string | undefined {
    return this.getCurrentExecutionBinding(taskId)?.agent_session_id;
  }

  /**
   * The session id to project for one agent, or undefined when that agent is
   * not the task's binding agent. This is the safe projection every execution
   * path uses; `getAgentSessionId` is the global read for non-executing
   * consumers.
   */
  getAgentSessionIdAt(taskId: string, agentId: string): string | undefined {
    return this.getAgentSessionBindingFor(taskId, agentId)?.agent_session_id;
  }

  /** Only the sid → task direction needs the agent: `(agent, sid)` is unique. */
  getTaskId(agentId: string, agentSessionId: string): string | undefined {
    return (
      this.db
        .prepare(
          "SELECT task_id FROM agent_sessions WHERE agent_key = ? AND agent_session_id = ? AND task_id IS NOT NULL",
        )
        .get(agentId, agentSessionId) as { task_id: string } | undefined
    )?.task_id;
  }

  /** The binding row, but only when the named agent owns it. */
  getAgentSessionBindingFor(
    taskId: string,
    agentId: string,
  ): AgentSessionRow | undefined {
    const row = this.getCurrentExecutionBinding(taskId);
    if (row?.agent_key !== agentId) return undefined;
    return row;
  }

  /**
   * Current execution binding for a task, **independent of this Store's agent
   * scope**. The binding is a task fact, not an agent fact: there is at most
   * one, globally, so every internal read goes through here rather than
   * through the agent-scoped lookup that external reads use.
   */
  getCurrentExecutionBinding(taskId: string): AgentSessionRow | undefined {
    return this.db
      .prepare(
        "SELECT * FROM agent_sessions WHERE task_id = ? ORDER BY created_at DESC LIMIT 1",
      )
      .get(taskId) as AgentSessionRow | undefined;
  }

  /** The current binding as an agent-agnostic value, or null. */
  currentBinding(taskId: string): ExecutionBinding | null {
    const row = this.getCurrentExecutionBinding(taskId);
    if (!row) return null;
    return { agentId: row.agent_key, sessionId: row.agent_session_id };
  }

  /**
   * Attach the first execution to a task. A task has at most one current
   * execution: an existing binding for a different execution is refused, which
   * is what makes "adopt" impossible and forces an owner change to go through
   * the replace path with its guards.
   */
  attachAgentSession(
    taskId: string,
    agentId: string,
    agentSessionId: string,
  ): AgentSessionRow {
    return this.deps.writeBindings(() => {
      if (!this.getTaskIncludingDeleted(taskId)) {
        throw new Error(`Task not found: ${taskId}`);
      }
      const before = this.currentBinding(taskId);
      if (before) {
        if (before.agentId === agentId && before.sessionId === agentSessionId) {
          return this.getAgentSessionBindingFor(taskId, agentId)!;
        }
        throw new Error(
          `Task already has an execution binding: ${taskId} (${before.agentId})`,
        );
      }
      this.insertBindingRow(taskId, agentId, agentSessionId);
      this.deps.collectBindingChange(taskId, before);
      return this.getAgentSessionBindingFor(taskId, agentId)!;
    });
  }

  /**
   * Replace the current execution for a stable WebAgent task. This is the one
   * write used by both classes of replacement:
   *
   * - **owner change** — allowed only by the rotation triggers, guarded by the
   *   caller against stealing an owner that is still configured;
   * - **same-owner rebuild** — Root slot materialization, explicit `/clear`,
   *   `/compact`.
   *
   * Both bump the task's generation; the difference is policy, not storage.
   * A replacement whose `(agentId, sessionId)` is unchanged is a no-op (the
   * requested cwd still lands, so a re-run of `/clear` can move the task).
   */
  replaceAgentSession(
    taskId: string,
    agentId: string,
    agentSessionId: string,
    cwd?: string,
  ): AgentSessionRow {
    return this.deps.writeBindings(() => {
      const before = this.currentBinding(taskId);
      if (!before) throw new Error(`Task not found: ${taskId}`);
      if (cwd !== undefined) {
        // Written as given: the rotation path may deliberately carry a stored
        // spelling forward (a legacy `..` row the task actually runs in), and
        // folding here would silently move it.
        this.db
          .prepare("UPDATE tasks SET cwd = ? WHERE id = ?")
          .run(cwd, taskId);
      }
      if (before.agentId === agentId && before.sessionId === agentSessionId) {
        return this.getAgentSessionBindingFor(taskId, agentId)!;
      }
      this.db
        .prepare("DELETE FROM agent_sessions WHERE task_id = ?")
        .run(taskId);
      this.insertBindingRow(taskId, agentId, agentSessionId);
      this.deps.collectBindingChange(taskId, before);
      return this.getAgentSessionBindingFor(taskId, agentId)!;
    });
  }

  /**
   * Remove the current binding, leaving the task unowned (tombstone) or as an
   * empty owner slot (an exit gives the replacement Root its own empty slot).
   */
  detachAgentSession(taskId: string): AgentSessionRow | undefined {
    return this.deps.writeBindings(() => {
      const before = this.currentBinding(taskId);
      const row = this.getCurrentExecutionBinding(taskId);
      if (!before) return undefined;
      this.db
        .prepare("DELETE FROM agent_sessions WHERE task_id = ?")
        .run(taskId);
      this.deps.collectBindingChange(taskId, before);
      return row;
    });
  }

  /**
   * The single place a task/execution binding is created. Rejecting reserved
   * shapes here covers every write path (create, attach, replace, Root exit).
   */
  insertBindingRow(
    taskId: string,
    agentId: string,
    agentSessionId: string,
  ): void {
    assertStorableExecutionId(taskId, agentSessionId);
    this.db
      .prepare(
        "INSERT INTO agent_sessions (agent_key, agent_session_id, task_id, created_at) VALUES (?, ?, ?, ?)",
      )
      .run(agentId, agentSessionId, taskId, Date.now());
  }

  hasBinding(taskId: string): boolean {
    return this.getCurrentExecutionBinding(taskId) !== undefined;
  }

  /**
   * The agent currently bound to a task, if any. Whole-agent operations
   * (reload, retirement, lifecycle scoping) route through this.
   */
  getBindingAgent(taskId: string): string | undefined {
    return this.getCurrentExecutionBinding(taskId)?.agent_key;
  }

  /**
   * True when this live task belongs to an archived tree: its lineage starts
   * at a parentless non-Root task. Cheap single-task form of the list filter.
   */
  isArchivedTask(id: string): boolean {
    const lineage = this.getTaskLineage(id);
    return lineage !== undefined && lineage[0] !== this.deps.getRootTaskId();
  }

  /**
   * Returns a task row even if soft-deleted. Used by the public share
   * viewer, which must keep working after the owner deletes the source
   * task (events stay alive as long as any active share references them).
   */
  getTaskIncludingDeleted(id: string): TaskRow | undefined {
    return this.db.prepare("SELECT * FROM tasks WHERE id = ?").get(id) as
      TaskRow | undefined;
  }

  /**
   * Return the current lineage from Root (or the highest surviving ancestor)
   * to a task. Includes soft-deleted ancestors so callers can detect a
   * broken/hidden parent chain and revalidate it after acquiring a lock.
   * Returns undefined for a missing row or a cycle.
   */
  getTaskLineage(id: string): string[] | undefined {
    const reversed: string[] = [];
    const seen = new Set<string>();
    let current: TaskRow | undefined = this.getTaskIncludingDeleted(id);
    while (current) {
      if (seen.has(current.id)) return undefined;
      seen.add(current.id);
      reversed.push(current.id);
      if (current.parent_id === null) return reversed.reverse();
      current = this.getTaskIncludingDeleted(current.parent_id);
    }
    return undefined;
  }

  /**
   * The task's tree path (`@/parent/child`) for user-facing messages, or
   * undefined when the row is missing or the lineage is broken. Users read this
   * as the name of a task they can act on, unlike a raw id. Root is the path's
   * origin and is never a segment, matching what the input grammar resolves.
   */
  getTaskPath(id: string): string | undefined {
    const lineage = this.getTaskLineage(id);
    if (!lineage) return undefined;
    const segments =
      lineage[0] === this.deps.getRootTaskId() ? lineage.slice(1) : lineage;
    return formatTaskPath(
      segments.map(
        (taskId) =>
          this.getTaskIncludingDeleted(taskId)?.title ?? taskId.slice(0, 8),
      ),
    );
  }

  /** Detach every direct child so each becomes the top of its own tree. */
  private detachChildren(parentId: string): void {
    this.db
      .prepare("UPDATE tasks SET parent_id = NULL WHERE parent_id = ?")
      .run(parentId);
  }

  /**
   * Preserve each surviving child under the one global Root. A title
   * collision or a missing Root detaches the child instead of failing the
   * delete; the task and its records are never lost here.
   */
  reparentChildrenToRoot(parentId: string): void {
    const children = this.db
      .prepare("SELECT id, title, deleted_at FROM tasks WHERE parent_id = ?")
      .all(parentId) as Array<{
      id: string;
      title: string | null;
      deleted_at: number | null;
    }>;
    const collision = this.db.prepare(
      `SELECT 1 AS present FROM tasks
       WHERE parent_id = ? AND title = ? AND deleted_at IS NULL AND id != ?
       LIMIT 1`,
    );
    const reparent = this.db.prepare(
      "UPDATE tasks SET parent_id = ? WHERE id = ? AND parent_id = ?",
    );
    const detach = this.db.prepare(
      "UPDATE tasks SET parent_id = NULL WHERE id = ? AND parent_id = ?",
    );
    const root = this.getTaskIncludingDeleted(this.deps.getRootTaskId());
    for (const child of children) {
      if (!root || this.deps.isRootTaskId(child.id)) {
        detach.run(child.id, parentId);
        continue;
      }
      if (
        child.deleted_at === null &&
        child.title !== null &&
        collision.get(root.id, child.title, child.id)
      ) {
        detach.run(child.id, parentId);
        continue;
      }
      reparent.run(root.id, child.id, parentId);
    }
  }

  /**
   * Direct child ids of a task, regardless of which agent owns them (or
   * whether any binding exists at all).
   *
   * Deletion cascades follow the **task tree**, not an agent. Filtering by
   * owner here used to leave another agent's children behind, which is not a
   * behaviour worth preserving: it let a deleted parent keep live descendants
   * that the user can no longer reach.
   */
  listChildren(parentId: string): string[] {
    return (
      this.db
        .prepare(
          `SELECT s.id FROM tasks s
           WHERE s.parent_id = ? AND s.id != ? AND s.id != ?`,
        )
        .all(parentId, parentId, this.deps.getRootTaskId()) as Array<{
        id: string;
      }>
    ).map((row) => row.id);
  }

  /**
   * Every descendant of a task, transitively, regardless of owner. Used to
   * gate destructive operations (the DELETE/Root-reset busy check must see an
   * in-flight child owned by any agent) and to cascade deletion.
   */
  getDescendantTaskIds(rootId: string): string[] {
    const out: string[] = [];
    const queue = [rootId];
    while (queue.length > 0) {
      for (const child of this.listChildren(queue.pop()!)) {
        queue.push(child);
        out.push(child);
      }
    }
    return out;
  }

  requireLiveTask(taskId: string): TaskRow {
    const task = this.getTaskIncludingDeleted(taskId);
    if (task?.deleted_at !== null) {
      throw new Error(`Live task not found: ${taskId}`);
    }
    return task;
  }

  /** Delete tasks that have zero events and are older than minAgeS seconds. Returns IDs deleted. */
  deleteEmptyTasks(minAgeS: number): Array<{
    id: string;
    agentSessionId: string | null;
    agentId: string | null;
  }> {
    const empties = this.db
      .prepare(
        `
      SELECT s.id, a.agent_session_id, a.agent_key FROM tasks s
      JOIN agent_sessions a ON a.task_id = s.id
      LEFT JOIN events e ON e.task_id = s.id
      WHERE e.id IS NULL
        AND s.id != ?
        AND s.deleted_at IS NULL
        AND s.created_at <= ?
    `,
      )
      .all(this.deps.getRootTaskId(), Date.now() - minAgeS * 1000) as Array<{
      id: string;
      agent_session_id: string;
      agent_key: string;
    }>;
    if (empties.length === 0) return [];
    return this.deps.writeBindings(() => {
      const del = this.db.prepare("DELETE FROM tasks WHERE id = ?");
      const removed: Array<{
        id: string;
        agentSessionId: string | null;
        agentId: string | null;
      }> = [];
      for (const r of empties) {
        const beforeBinding: ExecutionBinding = {
          agentId: r.agent_key,
          sessionId: r.agent_session_id,
        };
        // A junk task may still be someone's parent; keep the children.
        // Outside an archived tree they go under Root; inside one they detach
        // and become their own archived tops, so GC never pulls archived
        // history back into the Root tree.
        const lineage = this.getTaskLineage(r.id);
        if (lineage !== undefined && lineage[0] !== this.deps.getRootTaskId()) {
          this.detachChildren(r.id);
        } else {
          this.reparentChildrenToRoot(r.id);
        }
        this.deps.failOutstandingDeliveriesForDeletedTask(r.id);
        del.run(r.id);
        this.deps.collectBindingChange(r.id, beforeBinding);
        removed.push({
          id: r.id,
          agentSessionId: r.agent_session_id,
          agentId: r.agent_key,
        });
      }
      return removed;
    });
  }

  updateTaskTitle(id: string, title: string): void {
    this.db.prepare("UPDATE tasks SET title = ? WHERE id = ?").run(title, id);
  }

  updateTaskWorkflowStatus(id: string, status: WorkflowStatus): void {
    this.db
      .prepare("UPDATE tasks SET workflow_status = ? WHERE id = ?")
      .run(status, id);
  }

  updateTaskLastActive(id: string): void {
    this.db
      .prepare("UPDATE tasks SET last_active_at = ? WHERE id = ?")
      .run(Date.now(), id);
  }

  /** Return the hidden summary waiting to be prepended to the next prompt. */
  getPendingCompactSummary(id: string): PendingCompactSummary | null {
    const row = this.db
      .prepare("SELECT pending_compact_summary FROM tasks WHERE id = ?")
      .get(id) as { pending_compact_summary: string | null } | undefined;
    const raw = row?.pending_compact_summary;
    if (raw == null) return null;

    try {
      const parsed = JSON.parse(raw) as unknown;
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        typeof (parsed as { summary?: unknown }).summary === "string" &&
        ((parsed as { seq?: unknown }).seq === null ||
          (typeof (parsed as { seq?: unknown }).seq === "number" &&
            Number.isInteger((parsed as { seq?: unknown }).seq) &&
            (parsed as { seq: number }).seq > 0))
      ) {
        return {
          summary: (parsed as { summary: string }).summary,
          seq: (parsed as { seq: number | null }).seq,
          raw,
        };
      }
    } catch {
      // Values written before the envelope format are plain text summaries.
    }
    return { summary: raw, seq: null, raw };
  }

  /**
   * Persist the visible assistant summary and its hidden pending copy together.
   * The latter is consumed only when the next real prompt is accepted.
   */
  saveCompactSummary(taskId: string, summary: string): EventRow {
    return this.db.transaction(() => {
      const seq = (
        this.db
          .prepare(
            "SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM events WHERE task_id = ?",
          )
          .get(taskId) as { next: number }
      ).next;
      const prev =
        (
          this.db
            .prepare(
              "SELECT seq FROM events WHERE task_id = ? AND type = 'assistant_message' AND json_extract(data, '$.compact') IS NOT NULL ORDER BY seq DESC LIMIT 1",
            )
            .get(taskId) as { seq: number } | undefined
        )?.seq ?? null;
      const eventData = JSON.stringify({ text: summary, compact: { prev } });
      this.db
        .prepare(
          "INSERT INTO events (task_id, seq, type, data, from_ref, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run(taskId, seq, "assistant_message", eventData, "agent", Date.now());
      const pending = JSON.stringify({ summary, seq });
      this.db
        .prepare("UPDATE tasks SET pending_compact_summary = ? WHERE id = ?")
        .run(pending, taskId);
      const row = this.db
        .prepare("SELECT * FROM events WHERE task_id = ? AND seq = ?")
        .get(taskId, seq) as EventRow;
      this.deps.recordCommittedEvent(row);
      return row;
    })();
  }

  /** Clear a pending summary, optionally only when it is still the expected value. */
  clearPendingCompactSummary(id: string, expected?: string): boolean {
    const result =
      expected === undefined
        ? this.db
            .prepare(
              "UPDATE tasks SET pending_compact_summary = NULL WHERE id = ?",
            )
            .run(id)
        : this.db
            .prepare(
              "UPDATE tasks SET pending_compact_summary = NULL WHERE id = ? AND pending_compact_summary = ?",
            )
            .run(id, expected);
    return result.changes > 0;
  }

  /**
   * Update a config option value (model, mode, reasoning_effort) for a task.
   *
   * `null` clears the column: the value is an execution fact, so a task whose
   * execution environment changed has no stored choice of its own rather than
   * an empty string. Only the named column is touched.
   */
  updateTaskConfig(id: string, configId: string, value: string | null): void {
    const column = (
      {
        model: "model",
        mode: "mode",
        reasoning_effort: "reasoning_effort",
        thought_level: "reasoning_effort",
      } as Record<string, string>
    )[configId];
    if (!column) return;
    const storedValue =
      value !== null && configId === "model"
        ? canonicalModelIdentity(value)
        : value;
    this.db
      .prepare(`UPDATE tasks SET ${column} = ? WHERE id = ?`)
      .run(storedValue, id);
  }

  getLatestArchiveFact(id: string): {
    originalParentId: string;
    originalParentRemoteHost: string | null;
  } | null {
    const rows = this.db
      .prepare(
        `SELECT data FROM events
         WHERE task_id = ? AND type = 'system_message'
         ORDER BY seq DESC`,
      )
      .all(id) as Array<{ data: string }>;
    for (const row of rows) {
      try {
        const data = JSON.parse(row.data) as {
          kind?: unknown;
          originalParentId?: unknown;
          originalParentRemoteHost?: unknown;
        };
        if (
          data.kind === "task_archive" &&
          typeof data.originalParentId === "string"
        ) {
          return {
            originalParentId: data.originalParentId,
            originalParentRemoteHost:
              typeof data.originalParentRemoteHost === "string"
                ? data.originalParentRemoteHost
                : null,
          };
        }
      } catch {
        // Ignore malformed rows.
      }
    }
    return null;
  }
}
