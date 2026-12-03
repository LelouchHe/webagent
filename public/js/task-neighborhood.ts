import type {
  TaskDetail,
  TaskDetailChild,
  TaskSummary,
} from "../../src/types.ts";
import { quoteShellWord } from "../../src/shared/task-reference.ts";
import type { TaskPath } from "../../src/task-path.ts";
import * as api from "./api.ts";
import {
  deriveLive,
  onceSource,
  refreshingSource,
  type LiveSource,
  type LiveState,
} from "./live-source.ts";
import {
  isViewedTaskArchived,
  loadTaskTree,
  taskTreeSource,
  type TaskTreeData,
} from "./task-topology.ts";

export interface TaskNode {
  id: string;
  title: string | null;
  cwd: string;
  cwdDisplay?: string;
  workflowStatus?: TaskSummary["workflowStatus"];
  host?: string;
  parentId: string | null;
  children: TaskNode[];
}

export interface TaskNeighborhood {
  readonly map: Map<string, TaskNode>;
  readonly current: TaskNode | undefined;
  readonly absoluteRoot: TaskNode | undefined;
  /** True for remote task relative navigation (paths stay relative to current). */
  readonly relativeOnly: boolean;
}

function nodeFromDetailChild(
  child: TaskDetailChild,
  parentId: string,
): TaskNode {
  if ("host" in child) {
    return {
      id: child.id,
      title: child.title,
      cwd: "",
      host: child.host,
      parentId,
      children: [],
    };
  }
  return {
    id: child.id,
    title: child.title,
    cwd: "",
    workflowStatus: child.workflowStatus,
    parentId,
    children: [],
  };
}

function isTaskDetailShape(value: unknown): value is TaskDetail {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return typeof record.id === "string" && Array.isArray(record.children);
}

export function buildLocalTreeMap(tree: TaskTreeData): Map<string, TaskNode> {
  const map = new Map<string, TaskNode>();
  for (const t of tree.tasks) {
    map.set(t.id, {
      id: t.id,
      title: t.title,
      cwd: t.cwd,
      cwdDisplay: t.cwdDisplay,
      workflowStatus: t.workflowStatus,
      parentId: t.parentId,
      children: [],
    });
  }
  for (const r of tree.remote) {
    if (r.host === null) continue;
    if (map.has(r.id)) continue;
    map.set(r.id, {
      id: r.id,
      title: r.title,
      cwd: "",
      workflowStatus: r.workflowStatus,
      host: r.host,
      parentId: r.parentId,
      children: [],
    });
  }
  for (const node of map.values()) {
    if (node.parentId) {
      const parent = map.get(node.parentId);
      if (parent) parent.children.push(node);
    }
  }
  return map;
}

function findTreeTop(node: TaskNode, map: Map<string, TaskNode>): TaskNode {
  let root = node;
  const climbed = new Set<string>();
  while (root.parentId) {
    if (climbed.has(root.id)) break;
    climbed.add(root.id);
    const parent = map.get(root.parentId);
    if (!parent) break;
    root = parent;
  }
  return root;
}

function findHubLocalRoot(
  map: Map<string, TaskNode>,
  tasks: readonly TaskSummary[],
): TaskNode | undefined {
  const rootSummary =
    tasks.find((t) => t.isRoot) ?? tasks.find((t) => t.parentId === null);
  return rootSummary ? map.get(rootSummary.id) : undefined;
}

export function buildLocalNeighborhood(
  currentId: string | null,
  tree: TaskTreeData,
): TaskNeighborhood {
  const map = buildLocalTreeMap(tree);
  const current = currentId ? map.get(currentId) : undefined;
  const absoluteRoot = current
    ? findTreeTop(current, map)
    : findHubLocalRoot(map, tree.tasks);
  return { map, current, absoluteRoot, relativeOnly: false };
}

function buildRemoteNeighborhood(
  currentDetail: TaskDetail,
  ancestors: readonly TaskDetail[],
): TaskNeighborhood {
  const map = new Map<string, TaskNode>();
  const details = [currentDetail, ...ancestors];
  for (const detail of details) {
    map.set(detail.id, {
      id: detail.id,
      title: detail.title,
      cwd: detail.cwd ?? "",
      cwdDisplay: detail.cwdDisplay,
      workflowStatus: detail.workflowStatus,
      parentId: detail.parentId,
      children: [],
    });
  }
  for (const detail of details) {
    for (const child of detail.children) {
      if (!map.has(child.id)) {
        map.set(child.id, nodeFromDetailChild(child, detail.id));
      }
    }
  }
  for (const node of map.values()) {
    if (node.parentId) map.get(node.parentId)?.children.push(node);
  }

  return {
    map,
    current: map.get(currentDetail.id),
    absoluteRoot: undefined,
    relativeOnly: true,
  };
}

export function compareTaskNodes(a: TaskNode, b: TaskNode): number {
  return (
    (a.title ?? a.id).localeCompare(b.title ?? b.id) || a.id.localeCompare(b.id)
  );
}

export function taskNodeName(node: TaskNode): string {
  return node.title ?? node.id;
}

function taskNodeSegment(node: TaskNode, map: Map<string, TaskNode>): string {
  const name = node.title;
  if (name === null) return node.id;
  const parent = node.parentId ? map.get(node.parentId) : undefined;
  if (
    parent?.children.some(
      (sibling) =>
        sibling.id !== node.id &&
        (sibling.title === name || sibling.id === name),
    )
  ) {
    return node.id;
  }
  return name;
}

export function statusLabel(node: TaskNode): string {
  return node.workflowStatus ?? "";
}

export function taskNodePath(
  node: TaskNode,
  map: Map<string, TaskNode>,
): string {
  const segments: string[] = [];
  const seen = new Set<string>();
  let current: TaskNode | undefined = node;
  while (current && !seen.has(current.id)) {
    seen.add(current.id);
    if (current.parentId === null) break;
    segments.push(taskNodeSegment(current, map));
    current = map.get(current.parentId);
  }
  const path = segments.reverse().map(quoteShellWord).join("/");
  return path ? `/${path}` : "/";
}

export function formatNodeTargetPath(
  node: TaskNode,
  neighborhood: TaskNeighborhood,
): string {
  if (!neighborhood.relativeOnly) {
    return taskNodePath(node, neighborhood.map);
  }
  const { map } = neighborhood;
  const parentOf = (entry: TaskNode): TaskNode | undefined =>
    entry.parentId === null ? undefined : map.get(entry.parentId);
  const depth = new Map<string, number>();
  for (
    let ancestor = neighborhood.current;
    ancestor;
    ancestor = parentOf(ancestor)
  ) {
    if (depth.has(ancestor.id)) break;
    depth.set(ancestor.id, depth.size);
  }
  const suffix: string[] = [];
  for (
    let target: TaskNode | undefined = node;
    target;
    target = parentOf(target)
  ) {
    const up = depth.get(target.id);
    if (up !== undefined) {
      return (
        [...Array<string>(up).fill(".."), ...suffix.reverse()].join("/") || "."
      );
    }
    if (suffix.length >= map.size) break;
    suffix.push(quoteShellWord(taskNodeSegment(target, map)));
  }
  return quoteShellWord(node.id);
}

export function getNeighborhoodLocalScope(
  neighborhood: TaskNeighborhood,
): TaskNode[] {
  const current = neighborhood.current;
  if (!current) return [];
  const out: TaskNode[] = [...current.children];
  if (current.parentId) {
    const parent = neighborhood.map.get(current.parentId);
    if (parent) {
      out.push(parent);
      for (const sibling of parent.children) {
        if (sibling.id !== current.id) out.push(sibling);
      }
    }
  }
  return out.sort(compareTaskNodes);
}

function matchesSegment(node: TaskNode, segment: string): boolean {
  const q = segment.toLowerCase();
  if (node.id.toLowerCase().startsWith(q)) return true;
  if (node.title?.toLowerCase().startsWith(q)) return true;
  return false;
}

function matchesSegmentExact(node: TaskNode, segment: string): boolean {
  if (node.id === segment) return true;
  if (node.title === segment) return true;
  return false;
}

export function resolveNeighborhoodPathNodes(
  neighborhood: TaskNeighborhood,
  path: TaskPath,
  exactFinal = false,
): TaskNode[] {
  const start = path.absolute
    ? neighborhood.absoluteRoot
    : neighborhood.current;
  if (!start) return [];
  let nodes: TaskNode[] = [start];

  for (let i = 0; i < path.segments.length; i++) {
    const seg = path.segments[i];
    if (seg === ".") continue;
    if (seg === "..") {
      nodes = nodes
        .map((n) => (n.parentId ? neighborhood.map.get(n.parentId) : undefined))
        .filter((n): n is TaskNode => Boolean(n));
      continue;
    }
    const exact = exactFinal || i < path.segments.length - 1;
    const next: TaskNode[] = [];
    for (const n of nodes) {
      for (const child of n.children) {
        if (
          exact ? matchesSegmentExact(child, seg) : matchesSegment(child, seg)
        ) {
          next.push(child);
        }
      }
    }
    nodes = next;
    if (nodes.length === 0) return [];
  }

  return nodes;
}

export function getNeighborhoodChildrenAtPath(
  neighborhood: TaskNeighborhood,
  path: TaskPath,
): { directory: TaskNode; children: TaskNode[] } | null {
  const resolved = resolveNeighborhoodPathNodes(neighborhood, path);
  if (resolved.length !== 1) return null;
  const directory = resolved[0];
  return {
    directory,
    children: [...directory.children].sort(compareTaskNodes),
  };
}

const EMPTY_REMOTE_NEIGHBORHOOD: TaskNeighborhood = {
  map: new Map(),
  current: undefined,
  absoluteRoot: undefined,
  relativeOnly: true,
};

async function fetchRemoteNeighborhood(
  currentId: string,
  path: TaskPath,
  includeBrowseParent = false,
): Promise<TaskNeighborhood> {
  let currentDetail: TaskDetail;
  try {
    const raw: unknown = await api.getTask(currentId);
    if (!isTaskDetailShape(raw)) return EMPTY_REMOTE_NEIGHBORHOOD;
    currentDetail = raw;
  } catch {
    return EMPTY_REMOTE_NEIGHBORHOOD;
  }

  let depth = 0;
  let ancestorCount = 1;
  for (const segment of path.segments) {
    if (segment === "..") depth--;
    else if (segment !== ".") depth++;
    ancestorCount = Math.max(ancestorCount, -depth);
  }
  if (includeBrowseParent) ancestorCount = Math.max(ancestorCount, 1 - depth);

  const ancestors: TaskDetail[] = [];
  const seen = new Set([currentId]);
  let parentId = currentDetail.parentId;
  while (
    parentId !== null &&
    ancestors.length < ancestorCount &&
    !seen.has(parentId)
  ) {
    try {
      const parent: unknown = await api.getTask(parentId);
      if (!isTaskDetailShape(parent) || parent.id !== parentId) break;
      ancestors.push(parent);
      seen.add(parentId);
      parentId = parent.parentId;
    } catch {
      break;
    }
  }

  return buildRemoteNeighborhood(currentDetail, ancestors);
}

function containsLocalTask(tree: TaskTreeData, taskId: string): boolean {
  return tree.tasks.some((task) => task.id === taskId);
}

let archivedTaskTreeSource: LiveSource<TaskTreeData> = refreshingSource(() =>
  api.listTaskTree(true),
);

export function resetArchivedTaskTreeCacheForTest(): void {
  archivedTaskTreeSource = refreshingSource(() => api.listTaskTree(true));
}

function isLiveError(state: unknown): state is { error: string } {
  return (
    typeof state === "object" &&
    state !== null &&
    !Array.isArray(state) &&
    "error" in state
  );
}

async function tryLoadArchivedTree(): Promise<TaskTreeData | null> {
  try {
    return await api.listTaskTree(true);
  } catch {
    // Archived-list failure must not block the remote detail fallback.
    return null;
  }
}

/**
 * Single neighborhood loader shared by `@` Tab expansion and Enter execution:
 * - Decides active vs archived by actual list membership (not only the viewed
 *   archived flag, which misses ancestor-archive changes from other clients).
 * - Falls back to the remote detail neighborhood otherwise (or the hub active
 *   Root for absolute `/` paths). An archived-list failure never blocks the
 *   detail fallback.
 */
export async function loadTaskNeighborhood(
  currentId: string | null,
  path: TaskPath,
): Promise<TaskNeighborhood> {
  if (currentId === null) {
    return buildLocalNeighborhood(null, await loadTaskTree());
  }
  if (isViewedTaskArchived()) {
    const archivedTree = await tryLoadArchivedTree();
    if (archivedTree && containsLocalTask(archivedTree, currentId)) {
      return buildLocalNeighborhood(currentId, archivedTree);
    }
    const activeTree = await loadTaskTree();
    if (containsLocalTask(activeTree, currentId)) {
      return buildLocalNeighborhood(currentId, activeTree);
    }
    if (path.absolute) {
      return buildLocalNeighborhood(null, activeTree);
    }
    return fetchRemoteNeighborhood(currentId, path);
  }
  const activeTree = await loadTaskTree();
  if (containsLocalTask(activeTree, currentId)) {
    return buildLocalNeighborhood(currentId, activeTree);
  }
  const archivedTree = await tryLoadArchivedTree();
  if (archivedTree && containsLocalTask(archivedTree, currentId)) {
    return buildLocalNeighborhood(currentId, archivedTree);
  }
  if (path.absolute) {
    return buildLocalNeighborhood(null, activeTree);
  }
  return fetchRemoteNeighborhood(currentId, path);
}

/**
 * Live neighborhood source for `@` autocomplete candidates:
 * - Keeps local tasks subscribed live to `taskTreeSource` /
 *   `archivedTaskTreeSource`, deciding active vs archived by actual list
 *   membership so concurrent topology changes update an open menu.
 * - Uses `onceSource` only for the remote detail fallback when neither local
 *   list contains `currentId`.
 */
export function createNeighborhoodSource(
  currentId: string | null,
  path: TaskPath,
): LiveSource<TaskNeighborhood> {
  const { absolute } = path;
  if (currentId === null) {
    return deriveLive(taskTreeSource, (tree) =>
      buildLocalNeighborhood(null, tree),
    );
  }
  const startArchived = isViewedTaskArchived();
  let secondaryStarted = false;
  let detailSource: LiveSource<TaskNeighborhood> | null = null;
  let stopSecondary: (() => void) | null = null;
  let stopDetail: (() => void) | null = null;

  function readLocal(
    source: LiveSource<TaskTreeData>,
  ):
    | { kind: "match"; tree: TaskTreeData }
    | { kind: "miss"; tree: TaskTreeData }
    | { kind: "loading" }
    | { kind: "error"; error: string } {
    const state = source.read();
    if (state === "loading") return { kind: "loading" };
    if (isLiveError(state)) return { kind: "error", error: state.error };
    return containsLocalTask(state, currentId!)
      ? { kind: "match", tree: state }
      : { kind: "miss", tree: state };
  }

  return {
    read(): LiveState<TaskNeighborhood> {
      const active = readLocal(taskTreeSource);
      const archived = readLocal(archivedTaskTreeSource);
      if (startArchived) {
        if (archived.kind === "match") {
          return buildLocalNeighborhood(currentId, archived.tree);
        }
        if (archived.kind === "loading") return "loading";
        if (active.kind === "match") {
          return buildLocalNeighborhood(currentId, active.tree);
        }
        if (active.kind === "loading") return "loading";
        if (active.kind === "error") return { error: active.error };
        if (absolute) return buildLocalNeighborhood(null, active.tree);
        return detailSource ? detailSource.read() : "loading";
      }
      if (active.kind === "match") {
        return buildLocalNeighborhood(currentId, active.tree);
      }
      if (active.kind === "loading") return "loading";
      if (active.kind === "error") return { error: active.error };
      if (archived.kind === "match") {
        return buildLocalNeighborhood(currentId, archived.tree);
      }
      if (archived.kind === "loading" && secondaryStarted) return "loading";
      if (absolute) return buildLocalNeighborhood(null, active.tree);
      return detailSource ? detailSource.read() : "loading";
    },
    watch(onChange) {
      let stopped = false;
      const primary = startArchived ? archivedTaskTreeSource : taskTreeSource;
      const secondary = startArchived ? taskTreeSource : archivedTaskTreeSource;

      const reconcile = (): void => {
        if (stopped) return;
        const primaryState = readLocal(primary);
        const primaryDoneWithoutMatch =
          primaryState.kind === "miss" ||
          (startArchived && primaryState.kind === "error");
        if (primaryDoneWithoutMatch && !secondaryStarted) {
          secondaryStarted = true;
          stopSecondary = secondary.watch(handleChange);
        }
        if (primaryDoneWithoutMatch && secondaryStarted && !absolute) {
          const secondaryState = readLocal(secondary);
          const secondaryDoneWithoutMatch =
            secondaryState.kind === "miss" ||
            (!startArchived && secondaryState.kind === "error");
          if (secondaryDoneWithoutMatch && detailSource === null) {
            detailSource = onceSource(() =>
              fetchRemoteNeighborhood(currentId, path, true),
            );
            stopDetail = detailSource.watch(handleChange);
          }
        }
      };

      const handleChange = (): void => {
        if (stopped) return;
        reconcile();
        onChange();
      };

      const stopPrimary = primary.watch(handleChange);
      reconcile();

      return () => {
        stopped = true;
        stopPrimary();
        stopSecondary?.();
        stopDetail?.();
      };
    },
  };
}
