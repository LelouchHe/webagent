import { canonicalCwd } from "../cwd-path.ts";
import type { WorkflowStatus } from "../shared/workflow-status.ts";
import {
  type LinkRemoteRole,
  type RemoteChildEdgeChange,
  type TaskRow,
} from "./types.ts";
import type { StoreInternal } from "./internal.ts";

export class RemoteRelationsStore {
  private readonly store: StoreInternal;
  private hasExternalParents = false;
  private knownChildEdgesByLocalTask: Map<
    string,
    Array<{ host: string; remoteTaskId: string }>
  > | null = null;
  private pendingEdgeChanges: RemoteChildEdgeChange[] = [];
  private readonly edgeObservers = new Set<
    (changes: readonly RemoteChildEdgeChange[]) => void
  >();

  constructor(store: StoreInternal) {
    this.store = store;
  }

  onRemoteChildEdgesCommitted(
    observer: (changes: readonly RemoteChildEdgeChange[]) => void,
  ): () => void {
    this.edgeObservers.add(observer);
    return () => {
      this.edgeObservers.delete(observer);
    };
  }

  withEdgeCheckpoint<T>(fn: () => T): T {
    const checkpoint = this.pendingEdgeChanges.length;
    try {
      return fn();
    } catch (error) {
      this.pendingEdgeChanges.length = checkpoint;
      throw error;
    }
  }

  flushEdgeChanges(): void {
    const batch = this.pendingEdgeChanges;
    this.pendingEdgeChanges = [];
    if (batch.length === 0) return;
    if (this.knownChildEdgesByLocalTask !== null) {
      for (const change of batch) {
        if (change.kind === "added") {
          const list =
            this.knownChildEdgesByLocalTask.get(change.localParentTaskId) ?? [];
          if (
            !list.some(
              (edge) =>
                edge.host === change.host &&
                edge.remoteTaskId === change.remoteTaskId,
            )
          ) {
            list.push({ host: change.host, remoteTaskId: change.remoteTaskId });
            this.knownChildEdgesByLocalTask.set(change.localParentTaskId, list);
          }
        } else {
          const list = this.knownChildEdgesByLocalTask.get(
            change.localParentTaskId,
          );
          if (!list) continue;
          const next = list.filter(
            (edge) =>
              !(
                edge.host === change.host &&
                edge.remoteTaskId === change.remoteTaskId
              ),
          );
          if (next.length === 0) {
            this.knownChildEdgesByLocalTask.delete(change.localParentTaskId);
          } else {
            this.knownChildEdgesByLocalTask.set(change.localParentTaskId, next);
          }
        }
      }
    }
    for (const observer of this.edgeObservers) observer(batch);
  }

  setHasExternalParents(value: boolean): void {
    this.hasExternalParents = value;
  }

  createExternalParentTask(input: {
    id: string;
    cwd: string;
    source: string;
    agentId: string;
    agentSessionId: string;
    externalParentId: string;
    remoteHost: string;
    title?: string;
    workflowStatus?: WorkflowStatus;
    creationAnchor: Record<string, unknown>;
  }): TaskRow {
    if (this.store.isRootTaskId(input.id)) {
      throw new Error(
        `Reserved Root id cannot be created as an ordinary task: ${input.id}`,
      );
    }
    if (!input.externalParentId.trim()) {
      throw new Error("invalid_external_parent");
    }
    const created = this.store.writeBindings(() => {
      if (this.store.getTaskIncludingDeleted(input.externalParentId)) {
        throw new Error("external_parent_is_local");
      }
      if (!this.store.getTaskIncludingDeleted(this.store.getRootTaskId())) {
        this.store.insertRootRow(input.cwd);
      }
      const now = Date.now();
      this.store.db
        .prepare(
          `INSERT INTO tasks
           (id, cwd, source, parent_id, title, workflow_status, created_at, last_active_at)
           VALUES (?, ?, ?, NULL, ?, ?, ?, ?)`,
        )
        .run(
          input.id,
          canonicalCwd(input.cwd),
          input.source,
          input.title ?? input.id,
          input.workflowStatus ?? "idle",
          now,
          now,
        );
      this.store.insertBindingRow(
        input.id,
        input.agentId,
        input.agentSessionId,
      );
      this.store.collectBindingChange(input.id, null);
      this.store.db
        .prepare(
          `INSERT INTO remote_tasks
             (local_task_id, remote_task_id, remote_role, remote_host)
             VALUES (?, ?, 'parent', ?)`,
        )
        .run(input.id, input.externalParentId, input.remoteHost);
      this.store.saveEvent(input.id, "system_message", input.creationAnchor, {
        from_ref: "system",
      });
      return this.store.db
        .prepare("SELECT * FROM tasks WHERE id = ?")
        .get(input.id) as TaskRow;
    });
    this.hasExternalParents = true;
    return created;
  }

  listRemoteChildren(): Array<{
    local_task_id: string;
    remote_task_id: string;
    remote_host: string;
  }> {
    const rows = this.store.db
      .prepare(
        `SELECT local_task_id, remote_task_id, remote_host
           FROM remote_tasks
           WHERE remote_role = 'child'`,
      )
      .all() as Array<{
      local_task_id: string;
      remote_task_id: string;
      remote_host: string;
    }>;
    if (this.pendingEdgeChanges.length === 0) {
      const next = new Map<
        string,
        Array<{ host: string; remoteTaskId: string }>
      >();
      for (const row of rows) {
        const list = next.get(row.local_task_id) ?? [];
        list.push({ host: row.remote_host, remoteTaskId: row.remote_task_id });
        next.set(row.local_task_id, list);
      }
      this.knownChildEdgesByLocalTask = next;
    }
    return rows;
  }

  getRemoteChild(
    remoteHost: string,
    remoteTaskId: string,
  ):
    | {
        local_task_id: string;
        remote_task_id: string;
        remote_host: string;
      }
    | undefined {
    return this.store.db
      .prepare(
        `SELECT local_task_id, remote_task_id, remote_host
           FROM remote_tasks
           WHERE remote_role = 'child' AND remote_host = ? AND remote_task_id = ?`,
      )
      .get(remoteHost, remoteTaskId) as
      | {
          local_task_id: string;
          remote_task_id: string;
          remote_host: string;
        }
      | undefined;
  }

  getExternalParentId(taskId: string): string | null {
    const row = this.store.db
      .prepare(
        `SELECT remote_task_id FROM remote_tasks
         WHERE local_task_id = ? AND remote_role = 'parent'
         LIMIT 1`,
      )
      .get(taskId) as { remote_task_id: string } | undefined;
    return row?.remote_task_id ?? null;
  }

  getExternalParentLink(taskId: string):
    | {
        remote_task_id: string;
        remote_host: string;
      }
    | undefined {
    if (!this.hasExternalParents) return undefined;
    return this.store.db
      .prepare(
        `SELECT remote_task_id, remote_host FROM remote_tasks
         WHERE local_task_id = ? AND remote_role = 'parent'
         LIMIT 1`,
      )
      .get(taskId) as
      | {
          remote_task_id: string;
          remote_host: string;
        }
      | undefined;
  }

  getLatestInboundSourceLabel(
    recipientTaskId: string,
    sourceTaskId: string,
    remoteRole: LinkRemoteRole,
    remoteHost: string,
  ): string | null {
    const row = this.store.db
      .prepare(
        `SELECT d.source_label
         FROM deliveries d
         JOIN messages m ON m.id = d.message_id
         WHERE d.recipient_task_id = ?
           AND m.source_task_id = ?
           AND d.source_remote_role = ?
           AND d.source_remote_host = ?
         ORDER BY d.rowid DESC
         LIMIT 1`,
      )
      .get(recipientTaskId, sourceTaskId, remoteRole, remoteHost) as
      { source_label: string | null } | undefined;
    const trimmed = row?.source_label?.trim();
    return trimmed && trimmed.length > 0 ? trimmed : null;
  }

  getRemoteChildTitle(
    localParentTaskId: string,
    remoteTaskId: string,
  ): string | null {
    const edgeRow = this.store.db
      .prepare(
        `SELECT title
         FROM remote_tasks
         WHERE remote_role = 'child'
           AND local_task_id = ?
           AND remote_task_id = ?`,
      )
      .get(localParentTaskId, remoteTaskId) as { title: unknown } | undefined;
    if (typeof edgeRow?.title === "string" && edgeRow.title.trim().length > 0) {
      return edgeRow.title;
    }
    const row = this.store.db
      .prepare(
        `SELECT json_extract(data, '$.taskTitle') AS title
         FROM events
         WHERE task_id = ? AND type = 'system_message'
           AND json_extract(data, '$.kind') = 'task_created'
           AND json_extract(data, '$.taskId') = ?
         ORDER BY seq DESC
         LIMIT 1`,
      )
      .get(localParentTaskId, remoteTaskId) as { title: unknown } | undefined;
    return typeof row?.title === "string" && row.title.trim().length > 0
      ? row.title
      : null;
  }

  getRemoteChildCreationInfo(
    localParentTaskId: string,
    remoteTaskId: string,
  ): { agentId: string | null; cwd: string | null } {
    const row = this.store.db
      .prepare(
        `SELECT json_extract(data, '$.agentId') AS agent_id,
                json_extract(data, '$.cwd') AS cwd
         FROM events
         WHERE task_id = ? AND type = 'system_message'
           AND json_extract(data, '$.kind') = 'task_created'
           AND json_extract(data, '$.taskId') = ?
         ORDER BY seq DESC
         LIMIT 1`,
      )
      .get(localParentTaskId, remoteTaskId) as
      { agent_id: unknown; cwd: unknown } | undefined;
    return {
      agentId:
        typeof row?.agent_id === "string" && row.agent_id.trim().length > 0
          ? row.agent_id
          : null,
      cwd:
        typeof row?.cwd === "string" && row.cwd.trim().length > 0
          ? row.cwd
          : null,
    };
  }

  recordRemoteChild(
    localParentTaskId: string,
    remoteTaskId: string,
    remoteHost: string,
    creation?: { data: Record<string, unknown>; fromRef: string },
    title?: string | null,
  ): boolean {
    return this.store.writeOutbox(() => {
      const existing = this.store.db
        .prepare(
          `SELECT local_task_id, remote_host FROM remote_tasks
           WHERE remote_role = 'child' AND remote_task_id = ?`,
        )
        .get(remoteTaskId) as
        { local_task_id: string; remote_host: string } | undefined;
      if (existing) {
        if (
          existing.local_task_id === localParentTaskId &&
          existing.remote_host === remoteHost
        ) {
          return false;
        }
        throw new Error("remote_child_link_conflict");
      }
      const storedTitle =
        typeof title === "string" && title.trim().length > 0
          ? title
          : typeof creation?.data.taskTitle === "string" &&
              creation.data.taskTitle.trim().length > 0
            ? creation.data.taskTitle
            : null;
      this.store.db
        .prepare(
          `INSERT INTO remote_tasks
           (local_task_id, remote_task_id, remote_role, remote_host, title)
           VALUES (?, ?, 'child', ?, ?)`,
        )
        .run(localParentTaskId, remoteTaskId, remoteHost, storedTitle);
      this.pendingEdgeChanges.push({
        kind: "added",
        host: remoteHost,
        remoteTaskId,
        localParentTaskId,
      });
      if (creation) {
        this.store.saveEvent(
          localParentTaskId,
          "system_message",
          creation.data,
          {
            from_ref: creation.fromRef,
          },
        );
      }
      return true;
    });
  }

  updateRemoteChildTitleInTransaction(
    remoteHost: string,
    localParentTaskId: string,
    remoteTaskId: string,
    title: string,
  ): boolean {
    const info = this.store.db
      .prepare(
        `UPDATE remote_tasks
         SET title = ?
         WHERE remote_role = 'child'
           AND remote_host = ?
           AND local_task_id = ?
           AND remote_task_id = ?`,
      )
      .run(title, remoteHost, localParentTaskId, remoteTaskId);
    return info.changes > 0;
  }

  deleteRemoteChildInTransaction(
    remoteHost: string,
    localParentTaskId: string,
    remoteTaskId: string,
  ): boolean {
    const result = this.store.db
      .prepare(
        `DELETE FROM remote_tasks
         WHERE remote_role = 'child'
           AND remote_host = ?
           AND local_task_id = ?
           AND remote_task_id = ?`,
      )
      .run(remoteHost, localParentTaskId, remoteTaskId);
    if (result.changes > 0) {
      this.pendingEdgeChanges.push({
        kind: "removed",
        host: remoteHost,
        remoteTaskId,
        localParentTaskId,
      });
      return true;
    }
    return false;
  }

  deleteExternalParentLinkInTransaction(localTaskId: string): boolean {
    const result = this.store.db
      .prepare(
        `DELETE FROM remote_tasks
         WHERE local_task_id = ? AND remote_role = 'parent'`,
      )
      .run(localTaskId);
    return result.changes > 0;
  }

  recordRemovedChildEdges(localTaskId: string): void {
    if (this.edgeObservers.size === 0) return;
    if (this.knownChildEdgesByLocalTask !== null) {
      const seen = new Set<string>();
      for (const edge of this.knownChildEdgesByLocalTask.get(localTaskId) ??
        []) {
        seen.add(`${edge.host}\0${edge.remoteTaskId}`);
        this.pendingEdgeChanges.push({
          kind: "removed",
          host: edge.host,
          remoteTaskId: edge.remoteTaskId,
          localParentTaskId: localTaskId,
        });
      }
      for (const change of this.pendingEdgeChanges) {
        if (
          change.kind === "added" &&
          change.localParentTaskId === localTaskId
        ) {
          const key = `${change.host}\0${change.remoteTaskId}`;
          if (!seen.has(key)) {
            seen.add(key);
            this.pendingEdgeChanges.push({
              kind: "removed",
              host: change.host,
              remoteTaskId: change.remoteTaskId,
              localParentTaskId: localTaskId,
            });
          }
        }
      }
      return;
    }
    const childEdges = this.store.db
      .prepare(
        `SELECT remote_task_id, remote_host
           FROM remote_tasks
           WHERE local_task_id = ? AND remote_role = 'child'`,
      )
      .all(localTaskId) as Array<{
      remote_task_id: string;
      remote_host: string;
    }>;
    for (const edge of childEdges) {
      this.pendingEdgeChanges.push({
        kind: "removed",
        host: edge.remote_host,
        remoteTaskId: edge.remote_task_id,
        localParentTaskId: localTaskId,
      });
    }
  }

  deleteRemoteRelationsForLocalTaskInTransaction(localTaskId: string): void {
    this.recordRemovedChildEdges(localTaskId);
    this.store.db
      .prepare("DELETE FROM remote_tasks WHERE local_task_id = ?")
      .run(localTaskId);
  }
}
