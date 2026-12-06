// The viewed task's relations: the task itself, its parent, and its direct
// children, each with its current title.
//
// They are read from the task detail (`GET /api/v1/tasks/:id`), which is routed
// by task id, so a remote task's relations are answered by its owner and
// include cross-host edges (an external parent, remote children). Whether a
// task is active or archived plays no part: archiving a tree keeps every edge
// inside it, and only a detach (archive of the task itself, `child_left`) or a
// delete removes one.
//
// The set comes from detail, never from the task list or event payloads.
// Activation can reuse its own detail if no invalidation intervenes. For
// refreshes, only the newest read applies; failure leaves the set unknown.

import * as api from "./api.ts";
import { log } from "./log.ts";
import type { TaskDetail } from "../../src/types.ts";

export interface TaskRelations {
  readonly taskId: string;
  /** The parent from the detail, including an external parent; null if none. */
  readonly parentId: string | null;
  /** Self, parent, and children by id; a null title is unknown (always for
   *  the parent, whose title the detail does not carry). */
  readonly titles: ReadonlyMap<string, string | null>;
}

let viewedTaskId: string | null = null;
let relations: TaskRelations | null = null;
let readSeq = 0;
// Invalidation also fences activation requests for tasks not yet in view.
let revision = 0;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

function relationsFromDetail(detail: TaskDetail): TaskRelations | null {
  if (!Array.isArray(detail.children) || !Object.hasOwn(detail, "parentId")) {
    log.warn("Task detail did not include relations", { taskId: detail.id });
    return null;
  }
  const titles = new Map<string, string | null>([[detail.id, detail.title]]);
  for (const child of detail.children) titles.set(child.id, child.title);
  if (detail.parentId !== null) titles.set(detail.parentId, null);
  return { taskId: detail.id, parentId: detail.parentId, titles };
}

async function readRelations(): Promise<void> {
  const taskId = viewedTaskId;
  if (taskId === null) return;
  const seq = ++readSeq;
  const isCurrent = () => seq === readSeq && viewedTaskId === taskId;
  try {
    const detail = await api.getTask(taskId);
    if (!isCurrent()) return;
    relations = relationsFromDetail(detail);
  } catch {
    if (!isCurrent()) return;
    relations = null;
  }
  notify();
}

/** Capture before issuing the detail request used by activation. */
export function taskRelationsRevision(): number {
  return revision;
}

/** Reuse the activation detail unless a newer read or invalidation intervened. */
export function setRelationsView(
  taskId: string | null,
  seed?: { detail: TaskDetail; revision: number },
): void {
  if (seed?.revision === revision) {
    viewedTaskId = taskId;
    relations = relationsFromDetail(seed.detail);
    readSeq += 1;
    notify();
    return;
  }
  if (taskId === viewedTaskId) return;
  viewedTaskId = taskId;
  relations = null;
  readSeq += 1;
  notify();
  if (taskId !== null) void readRelations();
}

/** A different transcript may render before its task is activated. */
export function clearOtherTaskRelations(taskId: string): void {
  if (viewedTaskId !== taskId) setRelationsView(null);
}

/** Invalidate pending activation details as well as an affected live view. */
export function invalidateTaskRelations(affectedTaskId?: string): void {
  revision += 1;
  if (affectedTaskId === undefined || affectedTaskId === viewedTaskId) {
    void readRelations();
  }
}

/**
 * A new connection generation: what the old stream taught may be stale, so
 * the relations become unknown (reads in flight are dropped) until the new
 * stream's handshake re-reads them. The viewed task stays: a reconnect that
 * keeps the same task does not activate it again.
 */
export function resetTaskRelations(): void {
  relations = null;
  revision += 1;
  readSeq += 1;
  notify();
}

/** The viewed task's relations, or null while unknown. */
export function currentTaskRelations(): TaskRelations | null {
  return relations;
}

export function onTaskRelationsChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
