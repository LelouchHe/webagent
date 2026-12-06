// The status bar's reference binding: the parent of the one task this client
// is viewing.
//
// The coordinate on the cwd field answers a single question — "is this task
// running on an agent other than the one it should have inherited?" — and the
// expected agent is its parent's confirmed binding. That is one fact about one
// task, not a collection.
//
// Reads are chosen to answer exactly that question:
//
// - the parent id often arrives with the task itself (the detail read that
//   activated the task), so only the parent's `GET /tasks/<parentId>` is
//   needed to learn its binding;
// - without a hint, `GET /tasks/<currentTaskId>` supplies the parent link and
//   the parent read follows when there is one;
// - the shared task list (`loadTaskList`) is *not* used for this. It exists for
//   the pickers and for the "has this connection's list arrived" flag only.
//
// Ownership: every read is scoped to the connection generation and the task it
// was issued for, so a late response cannot describe a task the client left.
//
// Events for the parent update it directly once the parent id is known. Every
// activation payload the client consumes carries the parent link *and* the
// parent's binding, so activation never has to ask: the only reads left are a
// safety net for a payload that could not supply them.

import type { TaskSummary } from "../../src/types.ts";
import * as api from "./api.ts";
import { HTTP_STATUS } from "../../src/http-status.ts";
import { resetTaskRelations, setRelationsView } from "./task-relations.ts";
import type { LiveSource, LiveState } from "./live-source.ts";

/** The confirmed parent of a task, with its binding and relative host when known. */
export interface ParentBinding {
  parentId: string;
  agentId: string | null;
  /** Non-null only when the viewed task is its parent's remote child edge. */
  host: string | null;
}

/** The current task's parent, in every state it can be in. */
type ParentRef =
  | { taskId: string; status: "unknown" }
  | { taskId: string; status: "pending"; parentId: string }
  | { taskId: string; status: "none" }
  | {
      taskId: string;
      status: "known";
      parentId: string;
      agentId: string | null;
      host: string | null;
    };

/** Active or archived hub task list together with remote child placeholder rows. */
export interface TaskTreeData {
  readonly tasks: TaskSummary[];
  readonly remote: api.RemoteTaskSummary[];
}

/** What an activation payload knows about the task's parent. */
export interface ParentHint {
  /** The parent task, or null when the activated task has none. */
  parentId: string | null;
  /**
   * The parent's confirmed binding; omitted when the parent is external and
   * its binding is unknown to the responding instance.
   */
  agentId?: string | null;
}

let generation = 0;
let listLoaded = false;
let viewedTaskId: string | null = null;
/** The server's archived fact for the viewed task, refreshed by its detail. */
let viewedTaskArchived = false;
let parentRef: ParentRef | null = null;
let pending: { generation: number; promise: Promise<TaskTreeData> } | null =
  null;
/** Issue order of list reads; the shown list only moves forward. */
let listRequestSeq = 0;
/**
 * What `taskListSource` shows: the last list a read resolved with. A picker
 * that watches the source paints it at once and repaints when a newer read
 * lands, instead of waiting a round trip on every open.
 *
 * It is deliberately not part of the per-generation state above:
 *
 * - it never claims that a connection's list has arrived (`listLoaded` keeps
 *   its own answer);
 * - it survives a generation change, because a reconnect is exactly when a
 *   menu would otherwise wait a round trip, and every watch refreshes it;
 * - order is decided by one rule only: a read may only replace it when it was
 *   issued after the read that produced the current list, so a late response
 *   can never overwrite a newer one.
 */
let displayList: TaskSummary[] | null = null;
let displayRemote: api.RemoteTaskSummary[] = [];
let displaySeq = 0;
/** Why the last read failed, shown only while there is no list at all. */
let displayError: string | null = null;
const listWatchers = new Set<() => void>();

function notifyListWatchers(): void {
  for (const onChange of [...listWatchers]) onChange();
}

const changeListeners: (() => void)[] = [];

/** Repaint hooks (the status bar, an open menu) run after any change. */
export function subscribeTaskTopology(listener: () => void): void {
  changeListeners.push(listener);
}

function notifyChange(): void {
  for (const listener of changeListeners) listener();
}

/**
 * Start a new connection generation: a (re)connect or a reload. Everything
 * learned by the previous stream is dropped, including the parent reference,
 * the unresolved-window table, and the "list arrived" flag.
 */
export function beginTaskTopologyGeneration(): void {
  generation += 1;
  listLoaded = false;
  viewedTaskId = null;
  viewedTaskArchived = false;
  parentRef = null;
  pending = null;
  // A new connection may have missed structural events; the next activation
  // reads the viewed task's relations again.
  resetTaskRelations();
  notifyChange();
}

export function currentParentId(taskId: string | null): string | null {
  if (taskId === null || parentRef?.taskId !== taskId) return null;
  if (parentRef.status === "known" || parentRef.status === "pending") {
    return parentRef.parentId;
  }
  return null;
}

/**
 * Tell the module which task the client is now viewing.
 *
 * `hint` is what the payload that activated the task already knows: its parent
 * link and the parent's binding. With a hint the reference settles immediately
 * and no request is made; without one the module asks the task detail for the
 * link. A different task always resets the reference; the same task with a hint
 * can still complete an unresolved one.
 */
export function setCurrentTask(taskId: string | null, hint?: ParentHint): void {
  if (taskId === viewedTaskId) {
    if (hint !== undefined && taskId !== null) applyParentHint(taskId, hint);
    return;
  }
  viewedTaskId = taskId;
  viewedTaskArchived = false;
  if (taskId === null) {
    parentRef = null;
    notifyChange();
    return;
  }
  if (hint !== undefined) {
    if (hint.parentId !== null && hint.agentId === undefined) {
      beginParentLookup(taskId, hint.parentId);
      return;
    }
    parentRef = settleHint(taskId, hint);
    notifyChange();
    return;
  }
  parentRef = { taskId, status: "unknown" };
  notifyChange();
  void resolveParentFromTaskDetail(generation, taskId);
}

/**
 * An archive detached `taskId` from its parent. Every client that learns the
 * fact — the initiator and any other client receiving the `task_archive`
 * system message — settles the parent reference (only when it is the viewed
 * task) and invalidates cached task-list views (`/switch`). The epoch bump is
 * what lets an open menu refetch instead of serving pre-archive rows.
 */
export function noteTaskArchived(taskId: string): void {
  if (viewedTaskId === taskId) {
    viewedTaskArchived = true;
    parentRef = { taskId, status: "none" };
  }
  // Menus repaint from their cached rows; a menu opened after this fact reads
  // the list again. No epoch fence is kept for requests already in flight.
  notifyChange();
}

/** A restored task re-enters the active tree; re-resolve its parent link. */
export function noteTaskUnarchived(taskId: string): void {
  if (viewedTaskId !== taskId) return;
  viewedTaskArchived = false;
  parentRef = { taskId, status: "unknown" };
  notifyChange();
  void resolveParentFromTaskDetail(generation, taskId);
}

/**
 * Record the server's archived fact for the viewed task. Every activation
 * path that reads the task detail calls this; the fact is plain state, not a
 * cache or watcher.
 */
export function setViewedTaskArchived(taskId: string, archived: boolean): void {
  if (viewedTaskId !== taskId) return;
  viewedTaskArchived = archived;
  notifyChange();
}

/** Whether the viewed task is known to belong to an archived tree. */
export function isViewedTaskArchived(): boolean {
  return viewedTaskArchived;
}

function settleHint(taskId: string, hint: ParentHint): ParentRef {
  return hint.parentId === null
    ? { taskId, status: "none" }
    : {
        taskId,
        status: "known",
        parentId: hint.parentId,
        agentId: hint.agentId ?? null,
        host: null,
      };
}

/**
 * Whether the current task's parent has been settled: it has no parent, or its
 * parent's binding was read. `false` means "not looked up yet" — the status
 * bar must not draw a coordinate from it.
 */
export function isParentResolved(taskId: string | null): boolean {
  const ref = parentRef;
  if (taskId === null || ref?.taskId !== taskId) return false;
  return ref.status === "none" || ref.status === "known";
}

/**
 * The current task's parent, or null when it has none or the reference is not
 * settled yet. A parent that exists without a confirmed binding is reported
 * with `agentId: null` rather than being collapsed into "no parent".
 */
export function parentOf(taskId: string | null): ParentBinding | null {
  if (taskId === null || parentRef === null) return null;
  if (parentRef.taskId !== taskId) return null;
  if (parentRef.status !== "known") return null;
  return {
    parentId: parentRef.parentId,
    agentId: parentRef.agentId,
    host: parentRef.host,
  };
}

/** Re-resolve the viewed task's parent via the existing detail lookup. */
export function refreshCurrentTaskParent(taskId: string): void {
  if (viewedTaskId !== taskId) return;
  const knownParentId = currentParentId(taskId);
  if (knownParentId !== null) {
    beginParentLookup(taskId, knownParentId);
    return;
  }
  parentRef = { taskId, status: "unknown" };
  notifyChange();
  void resolveParentFromTaskDetail(generation, taskId);
}

/**
 * Apply one `task_created`-shaped payload.
 *
 * Only the current task's parent is tracked. Once the parent id is known the
 * event updates the reference directly; while it is still unknown the fact is
 * remembered for the unresolved window, because a rotation that arrives before
 * the client knows which task is the parent would otherwise be lost.
 */
export function observeTaskCreated(
  taskId: string,
  agentId: string | null | undefined,
): void {
  observeFact(taskId, agentId ?? null);
}

/**
 * The parent was deleted: its binding is gone, so the caller falls back to its
 * own default. The reference stays resolved, which is what makes an older read
 * unable to resurrect it.
 */
export function observeTaskDeleted(taskId: string): void {
  observeFact(taskId, null);
}

function observeFact(taskId: string, agentId: string | null): void {
  const ref = parentRef;
  if (ref?.taskId !== viewedTaskId) return;
  if (ref.status === "unknown" || ref.status === "none") return;
  if (taskId !== ref.parentId) return;
  const host = ref.status === "known" ? ref.host : null;
  parentRef = { ...ref, status: "known", agentId, host };
  notifyChange();
}

/**
 * Entry-level baseline for a task row: the agent prefix it must carry, or
 * null when it shows its cwd alone. The baseline is the current task's own
 * binding — deliberately a different reference from the status bar, which
 * compares against what the current task *should have inherited*.
 *
 * `null` here means "do not print an agent", which covers three different
 * situations that must stay distinguishable to the caller:
 * - the list for this generation has not arrived yet (nothing may be claimed),
 * - the entry has no confirmed binding (there is no agent to name),
 * - the entry matches the current task's binding.
 */
export function entryAgentLabel(
  entryAgentId: string | null,
  currentTaskId: string | null,
  currentAgentId: string | null,
): string | null {
  if (entryAgentId === null) return null;
  if (!listLoaded) return null;
  if (currentAgentId === null) return entryAgentId;
  return entryAgentId === currentAgentId ? null : entryAgentId;
}

/**
 * Row coordinate for `/switch` rows (`agent@host:cwd`, matching create
 * coordinate syntax):
 * - agent: `entryAgentLabel` (baseline = current task's agent).
 * - host: hub-relative — remote placeholder rows always show `@host`; local
 *   rows never do.
 * - cwd: always shown when present.
 */
export function switchRowCoordinate(input: {
  agentId: string | null;
  host?: string | null;
  cwd: string;
  currentTaskId: string | null;
  currentAgentId: string | null;
}): string {
  const agentLabel = entryAgentLabel(
    input.agentId,
    input.currentTaskId,
    input.currentAgentId,
  );
  const hostPart = input.host ? `@${input.host}` : "";
  const prefix = `${agentLabel ?? ""}${hostPart}`;
  if (!prefix) return input.cwd;
  return input.cwd ? `${prefix}:${input.cwd}` : prefix;
}

/** A hint can complete an unresolved reference on a re-announced task. */
function applyParentHint(taskId: string, hint: ParentHint): void {
  const ref = parentRef;
  if (ref?.taskId !== taskId) return;
  if (ref.status !== "unknown") return;
  if (hint.parentId !== null && hint.agentId === undefined) {
    beginParentLookup(taskId, hint.parentId);
    return;
  }
  parentRef = settleHint(taskId, hint);
  notifyChange();
}

/** We know the parent id; only its binding is missing. */
function beginParentLookup(taskId: string, parentId: string): void {
  parentRef = { taskId, status: "pending", parentId };
  notifyChange();
  void resolveParentFromDetail(generation, taskId, parentId);
}

/** Owned detail read for the current task's parent link (no hint available). */
async function resolveParentFromTaskDetail(
  ownerGeneration: number,
  ownerTaskId: string,
): Promise<void> {
  try {
    const task = await api.getTask(ownerTaskId);
    if (ownerGeneration !== generation || ownerTaskId !== viewedTaskId) return;
    const ref = parentRef;
    if (ref?.taskId !== ownerTaskId || ref.status !== "unknown") return;
    const parentId = task.parentId ?? null;
    if (parentId === null) {
      parentRef = { taskId: ownerTaskId, status: "none" };
      notifyChange();
      return;
    }
    beginParentLookup(ownerTaskId, parentId);
  } catch (err) {
    if (ownerGeneration !== generation || ownerTaskId !== viewedTaskId) return;
    const ref = parentRef;
    if (ref?.taskId !== ownerTaskId || ref.status !== "unknown") return;
    // A definite absence means the task itself is gone: there is no parent to
    // compare against. Any other failure stays unresolved (no prefix).
    if (err instanceof api.ApiError && err.status === HTTP_STATUS.NOT_FOUND) {
      parentRef = { taskId: ownerTaskId, status: "none" };
      notifyChange();
    }
  }
}

function resolveChildHost(
  ownerTaskId: string,
  parentId: string,
  children?: readonly { id: string; host?: string }[],
): string | null {
  const childEntry = children?.find((c) => c.id === ownerTaskId);
  if (childEntry?.host) return childEntry.host;
  return (
    displayRemote.find((r) => r.id === ownerTaskId && r.parentId === parentId)
      ?.host ?? null
  );
}

/** Owned detail read for one parent's binding. */
async function resolveParentFromDetail(
  ownerGeneration: number,
  ownerTaskId: string,
  parentId: string,
): Promise<void> {
  try {
    const task = await api.getTask(parentId);
    if (ownerGeneration !== generation || ownerTaskId !== viewedTaskId) return;
    const ref = parentRef;
    if (
      ref?.taskId !== ownerTaskId ||
      ref.status !== "pending" ||
      ref.parentId !== parentId
    ) {
      return;
    }
    parentRef = {
      taskId: ownerTaskId,
      status: "known",
      parentId,
      agentId: task.agentId ?? null,
      host: resolveChildHost(ownerTaskId, parentId, task.children),
    };
    notifyChange();
  } catch (err) {
    if (ownerGeneration !== generation || ownerTaskId !== viewedTaskId) return;
    const ref = parentRef;
    if (
      ref?.taskId !== ownerTaskId ||
      ref.status !== "pending" ||
      ref.parentId !== parentId
    ) {
      return;
    }
    // A definite absence means there is nothing to inherit; any other failure
    // leaves the reference unresolved instead of pretending it is unbound.
    if (err instanceof api.ApiError && err.status === HTTP_STATUS.NOT_FOUND) {
      parentRef = {
        taskId: ownerTaskId,
        status: "known",
        parentId,
        agentId: null,
        host: resolveChildHost(ownerTaskId, parentId),
      };
      notifyChange();
    }
  }
}

/**
 * Start one read of the task list and apply it when it is still the newest.
 *
 * A read marks the list loaded only for the connection generation that issued
 * it, so a read from a dead stream cannot speak for the new one.
 */
function startTaskListRequest(): {
  generation: number;
  promise: Promise<TaskTreeData>;
} {
  const requestGeneration = generation;
  const seq = ++listRequestSeq;
  const promise = api.listTaskTree().then(({ tasks, remote }) => {
    // The shown list is under its own guard: it is fed by every read
    // (including one whose generation has already been replaced), and only a
    // read issued later may replace it.
    const shown = seq > displaySeq;
    if (shown) {
      displaySeq = seq;
      displayList = tasks;
      displayRemote = remote;
      displayError = null;
    }
    if (requestGeneration === generation && !listLoaded) {
      listLoaded = true;
      notifyChange();
    }
    // Display watchers last, so a repaint can never stand between a read and
    // the loaded flag.
    if (shown) notifyListWatchers();
    return { tasks, remote };
  });
  // A failure only matters to watchers when there is nothing to show; a list
  // that is already there stays up. Callers still see the rejection.
  promise.catch((err: unknown) => {
    if (displayList !== null) return;
    displayError = err instanceof Error && err.message ? err.message : "error";
    notifyListWatchers();
  });
  return { generation: requestGeneration, promise };
}

/**
 * The task list as the pickers see it: the last list a read resolved with,
 * refreshed whenever a watch starts (joining a read already in flight).
 *
 * Display only. Execution (resolving a typed target) reads `loadTaskList()`
 * fresh, and nothing here answers "has this connection's list arrived" — see
 * the module comment on `displayList`.
 */
export const taskListSource: LiveSource<TaskSummary[]> = {
  read(): LiveState<TaskSummary[]> {
    if (displayList !== null) return displayList;
    return displayError !== null ? { error: displayError } : "loading";
  },
  watch(onChange) {
    listWatchers.add(onChange);
    // Refresh on watch. The outcome reaches watchers through the state above;
    // the rejection itself has nobody to report to here.
    loadTaskList().catch(() => undefined);
    return () => {
      listWatchers.delete(onChange);
    };
  },
};

/**
 * Same shared display cache as `taskListSource`, including remote child
 * placeholder rows for `@` navigation from local hub tasks.
 */
export const taskTreeSource: LiveSource<TaskTreeData> = {
  read(): LiveState<TaskTreeData> {
    if (displayList !== null) {
      return { tasks: displayList, remote: displayRemote };
    }
    return displayError !== null ? { error: displayError } : "loading";
  },
  watch(onChange) {
    listWatchers.add(onChange);
    loadTaskTree().catch(() => undefined);
    return () => {
      listWatchers.delete(onChange);
    };
  },
};

/**
 * Fetch the active hub task list plus remote child placeholder rows.
 */
export async function loadTaskTree(): Promise<TaskTreeData> {
  if (pending?.generation === generation) {
    return pending.promise;
  }
  const request = startTaskListRequest();
  pending = request;
  try {
    return await request.promise;
  } finally {
    if (pending === request) pending = null;
  }
}

/**
 * Fetch the task list and apply it to this generation. Concurrent callers in
 * one generation share the request; a result that resolves after a newer
 * generation started is returned to its caller but never applied. The list
 * only feeds the row-label flag here; the parent reference never comes from it.
 */
export async function loadTaskList(): Promise<TaskSummary[]> {
  return (await loadTaskTree()).tasks;
}

/**
 * A list read that never joins an in-flight request: the caller needs a read
 * that started now (a new connection, a structural fact), not one issued
 * before it.
 */
export function loadTaskListFresh(): Promise<TaskSummary[]> {
  return readFresh();
}

/** The list containing the current task; used by explicit `@` targets. */
export async function loadCurrentTreeTaskList(): Promise<TaskSummary[]> {
  const active = await loadTaskList();
  if (
    viewedTaskId === null ||
    active.some((task) => task.id === viewedTaskId)
  ) {
    return active;
  }
  return api.listTasks(true);
}

/**
 * Issue a read that never dedupes onto an in-flight one: `loadTaskList` shares
 * a pending request, but a fresh read promises it started now.
 */
async function readFresh(): Promise<TaskSummary[]> {
  const request = startTaskListRequest();
  pending = request;
  try {
    return (await request.promise).tasks;
  } finally {
    if (pending === request) pending = null;
  }
}

export function taskListWatchCountForTest(): number {
  return listWatchers.size;
}

/** Test seam: forget everything without bumping the visible generation. */
export function resetTaskTopologyForTest(): void {
  generation = 0;
  listLoaded = false;
  viewedTaskId = null;
  viewedTaskArchived = false;
  parentRef = null;
  pending = null;
  listRequestSeq = 0;
  displayList = null;
  displayRemote = [];
  displaySeq = 0;
  displayError = null;
  listWatchers.clear();
  setRelationsView(null);
  resetTaskRelations();
}
