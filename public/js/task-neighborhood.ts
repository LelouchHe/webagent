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
  isLiveError,
  onceSource,
  refreshingSource,
  type LiveSource,
  type LiveState,
} from "./live-source.ts";
import { log } from "./log.ts";
import {
  currentParentId,
  isViewedTaskArchived,
  loadTaskTree,
  taskTreeSource,
  type TaskTreeData,
} from "./task-topology.ts";
import {
  currentTaskRelations,
  onTaskRelationsChange,
} from "./task-relations.ts";

export interface TaskNode {
  id: string;
  title: string | null;
  cwd: string;
  cwdDisplay?: string;
  workflowStatus?: TaskSummary["workflowStatus"];
  host?: string;
  parentId: string | null;
  children: TaskNode[];
  childrenUnknown?: boolean;
}

export interface TaskNeighborhood {
  readonly map: Map<string, TaskNode>;
  readonly current: TaskNode | undefined;
  readonly absoluteRoot: TaskNode | undefined;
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
      childrenUnknown: true,
    };
  }
  return {
    id: child.id,
    title: child.title,
    cwd: "",
    workflowStatus: child.workflowStatus,
    parentId,
    children: [],
    childrenUnknown: true,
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
      childrenUnknown: true,
    });
  }
  linkTaskNodes(map);
  return map;
}

function linkTaskNodes(map: Map<string, TaskNode>): void {
  for (const node of map.values()) {
    if (node.parentId) map.get(node.parentId)?.children.push(node);
  }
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
  return { map, current, absoluteRoot };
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
  linkTaskNodes(map);

  return {
    map,
    current: map.get(currentDetail.id),
    absoluteRoot: undefined,
  };
}

function addExternalAncestry(
  local: TaskNeighborhood,
  detail: TaskNeighborhood,
): TaskNeighborhood {
  if (!detail.current?.parentId) return local;
  for (const [id, node] of detail.map) {
    if (!local.map.has(id)) local.map.set(id, { ...node, children: [] });
  }
  // Detail supplies the missing upward links. Keep the local subtree, since
  // detail only describes the direct children of the tasks it visited.
  const seen = new Set<string>();
  for (
    let node: TaskNode | undefined = detail.current;
    node && !seen.has(node.id);
    node = node.parentId ? detail.map.get(node.parentId) : undefined
  ) {
    seen.add(node.id);
    const localNode = local.map.get(node.id);
    if (localNode) localNode.parentId = node.parentId;
  }
  for (const node of local.map.values()) node.children = [];
  linkTaskNodes(local.map);
  return local;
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
  absolute: boolean,
): string {
  if (absolute) {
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
      const path =
        [...Array<string>(up).fill(".."), ...suffix.reverse()].join("/") || ".";
      // Keep a leading bang in the task name from becoming the @! marker.
      return path.startsWith("!") ? `./${path}` : path;
    }
    if (suffix.length >= map.size) break;
    suffix.push(quoteShellWord(taskNodeSegment(target, map)));
  }
  return quoteShellWord(node.id);
}

/**
 * Tasks a user `@` message may reach from the current task: its parent and
 * its direct children, the same rule agents follow. Everything else in the
 * neighborhood (siblings included) is navigation only.
 */
export function getNeighborhoodLocalScope(
  neighborhood: TaskNeighborhood,
): TaskNode[] {
  const current = neighborhood.current;
  if (!current) return [];
  const out: TaskNode[] = [...current.children];
  if (current.parentId) {
    const parent = neighborhood.map.get(current.parentId);
    if (parent) out.push(parent);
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
};

function neededAncestorCount(path: TaskPath, includeBrowseParent: boolean) {
  let depth = 0;
  let count = 0;
  for (const segment of path.segments) {
    if (segment === "..") depth--;
    else if (segment !== ".") depth++;
    count = Math.max(count, -depth);
  }
  return includeBrowseParent ? Math.max(count, 1 - depth) : count;
}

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

  const ancestorCount = Math.max(
    1,
    neededAncestorCount(path, includeBrowseParent),
  );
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

/**
 * The tree lists `taskId` without a parent, but its relations name one: an
 * external parent, which lives on the peer that created the task and is
 * therefore never in this instance's tree. Relative paths then follow the
 * detail chain, which routes to that peer.
 */
function hasParentOutsideTree(tree: TaskTreeData, taskId: string): boolean {
  const relations = currentTaskRelations();
  const parentId =
    relations?.taskId === taskId ? relations.parentId : currentParentId(taskId);
  return (
    parentId !== null &&
    tree.tasks.find((task) => task.id === taskId)?.parentId === null
  );
}

let archivedTaskTreeSource: LiveSource<TaskTreeData> = refreshingSource(() =>
  api.listTaskTree(true),
);

export function resetArchivedTaskTreeCacheForTest(): void {
  archivedTaskTreeSource = refreshingSource(() => api.listTaskTree(true));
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
async function loadBaseNeighborhood(
  currentId: string | null,
  path: TaskPath,
): Promise<TaskNeighborhood> {
  if (currentId === null) {
    return buildLocalNeighborhood(null, await loadTaskTree());
  }
  const fromTree = async (tree: TaskTreeData): Promise<TaskNeighborhood> => {
    const local = buildLocalNeighborhood(currentId, tree);
    if (
      path.absolute ||
      neededAncestorCount(path, false) === 0 ||
      !hasParentOutsideTree(tree, currentId)
    )
      return local;
    return addExternalAncestry(
      local,
      await fetchRemoteNeighborhood(currentId, path),
    );
  };
  if (isViewedTaskArchived()) {
    const archivedTree = await tryLoadArchivedTree();
    if (archivedTree && containsLocalTask(archivedTree, currentId)) {
      return fromTree(archivedTree);
    }
    const activeTree = await loadTaskTree();
    if (containsLocalTask(activeTree, currentId)) {
      return fromTree(activeTree);
    }
    if (path.absolute) {
      return buildLocalNeighborhood(null, activeTree);
    }
    return fetchRemoteNeighborhood(currentId, path);
  }
  const activeTree = await loadTaskTree();
  if (containsLocalTask(activeTree, currentId)) {
    return fromTree(activeTree);
  }
  const archivedTree = await tryLoadArchivedTree();
  if (archivedTree && containsLocalTask(archivedTree, currentId)) {
    return fromTree(archivedTree);
  }
  if (path.absolute) {
    return buildLocalNeighborhood(null, activeTree);
  }
  return fetchRemoteNeighborhood(currentId, path);
}

type ReadDetail = (id: string) => Promise<TaskDetail>;

async function hydrateTaskNode(
  node: TaskNode,
  map: Map<string, TaskNode>,
  readDetail: ReadDetail,
): Promise<void> {
  if (!node.childrenUnknown) return;
  const detail = await readDetail(node.id);
  if (!isTaskDetailShape(detail) || detail.id !== node.id) {
    throw new Error(`Invalid task detail for ${node.id}`);
  }
  node.workflowStatus = detail.workflowStatus;
  node.childrenUnknown = false;
  for (const child of detail.children) {
    if (node.children.some((item) => item.id === child.id)) continue;
    const entry = map.get(child.id) ?? nodeFromDetailChild(child, node.id);
    entry.parentId = node.id;
    map.set(entry.id, entry);
    node.children.push(entry);
  }
}

async function extendTaskPath(
  base: TaskNeighborhood,
  path: TaskPath,
  readDetail: ReadDetail,
): Promise<TaskNeighborhood> {
  if (![...base.map.values()].some((node) => node.childrenUnknown)) return base;
  const map = new Map<string, TaskNode>(
    [...base.map].map(([id, node]) => [id, { ...node, children: [] }]),
  );
  linkTaskNodes(map);
  const neighborhood = {
    map,
    current: base.current && map.get(base.current.id),
    absoluteRoot: base.absoluteRoot && map.get(base.absoluteRoot.id),
  };
  const prefix: TaskPath = { absolute: path.absolute, segments: [] };
  for (const segment of path.segments) {
    if (segment !== "." && segment !== "..") {
      await Promise.all(
        resolveNeighborhoodPathNodes(neighborhood, prefix, true).map((node) =>
          hydrateTaskNode(node, map, readDetail),
        ),
      );
    }
    prefix.segments.push(segment);
  }
  return neighborhood;
}

async function publishNeighborhoodMenu(
  neighborhood: TaskNeighborhood,
  path: TaskPath,
  readDetail: ReadDetail,
  publish: (value: TaskNeighborhood) => void,
  showPartial: boolean,
): Promise<void> {
  const resolved = resolveNeighborhoodPathNodes(
    neighborhood,
    path,
    !path.trailingSlash,
  );
  const directory = resolved.length === 1 ? resolved[0] : undefined;
  const hydrateRow = async (node: TaskNode): Promise<void> => {
    try {
      await hydrateTaskNode(node, neighborhood.map, readDetail);
    } catch (error) {
      log.debug("Task detail unavailable for menu row", {
        taskId: node.id,
        error,
      });
    }
  };
  if (directory?.childrenUnknown) {
    if (path.trailingSlash) {
      await hydrateTaskNode(directory, neighborhood.map, readDetail);
    } else {
      if (showPartial) publish(neighborhood);
      await hydrateRow(directory);
    }
  }
  publish(neighborhood);
  const visible =
    directory?.children ??
    (path.trailingSlash
      ? []
      : resolveNeighborhoodPathNodes(neighborhood, path));
  await Promise.all(
    visible.map(async (node) => {
      if (!node.childrenUnknown) return;
      await hydrateRow(node);
      publish(neighborhood);
    }),
  );
}

export async function loadTaskNeighborhood(
  currentId: string | null,
  path: TaskPath,
): Promise<TaskNeighborhood> {
  return extendTaskPath(
    await loadBaseNeighborhood(currentId, path),
    path,
    api.getTask,
  );
}

export function createNeighborhoodSource(
  currentId: string | null,
  path: TaskPath,
  menu = true,
): LiveSource<TaskNeighborhood> {
  const base = createBaseNeighborhoodSource(currentId, path);
  let expanded: LiveState<TaskNeighborhood> | undefined;
  return {
    read() {
      return expanded ?? base.read();
    },
    watch(onChange) {
      const reads = new Map<string, Promise<TaskDetail>>();
      const readDetail: ReadDetail = (id) => {
        const existing = reads.get(id);
        if (existing) return existing;
        const request = api.getTask(id);
        reads.set(id, request);
        return request;
      };
      let revision = 0;
      const refresh = () => {
        const current = ++revision;
        const value = base.read();
        if (value === "loading" || isLiveError(value)) {
          expanded = undefined;
          onChange();
          return;
        }
        const publish = (next: LiveState<TaskNeighborhood>) => {
          if (current !== revision) return;
          expanded = next;
          onChange();
        };
        void extendTaskPath(value, path, readDetail)
          .then(async (next) => {
            if (current !== revision) return;
            if (!menu) {
              publish(next);
              return;
            }
            // A refresh keeps its selectable rows until the directory is ready.
            const showPartial = expanded === undefined || isLiveError(expanded);
            await publishNeighborhoodMenu(
              next,
              path,
              readDetail,
              publish,
              showPartial,
            );
          })
          .catch((error: unknown) => {
            publish({
              error:
                error instanceof Error
                  ? error.message
                  : "Task detail unavailable",
            });
          });
      };
      const stopBase = base.watch(refresh);
      refresh();
      return () => {
        stopBase();
        revision++;
      };
    },
  };
}
/** Start from either local list, falling back to task detail for missing ancestry. */
function createBaseNeighborhoodSource(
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

  const needsDetail = (tree: TaskTreeData): boolean =>
    !absolute &&
    neededAncestorCount(path, true) > 0 &&
    hasParentOutsideTree(tree, currentId);
  const fromTree = (tree: TaskTreeData): TaskNeighborhood => {
    const local = buildLocalNeighborhood(currentId, tree);
    if (!needsDetail(tree) || !detailSource) return local;
    const detail = detailSource.read();
    return detail === "loading" || isLiveError(detail)
      ? local
      : addExternalAncestry(local, detail);
  };
  const startDetail = (onChange: () => void): void => {
    if (detailSource !== null) return;
    detailSource = onceSource(() =>
      fetchRemoteNeighborhood(currentId, path, true),
    );
    stopDetail = detailSource.watch(onChange);
  };

  return {
    read(): LiveState<TaskNeighborhood> {
      const active = readLocal(taskTreeSource);
      const archived = readLocal(archivedTaskTreeSource);
      if (startArchived) {
        if (archived.kind === "match") return fromTree(archived.tree);
        if (archived.kind === "loading") return "loading";
        if (active.kind === "match") return fromTree(active.tree);
        if (active.kind === "loading") return "loading";
        if (active.kind === "error") return { error: active.error };
        if (absolute) return buildLocalNeighborhood(null, active.tree);
        return detailSource ? detailSource.read() : "loading";
      }
      if (active.kind === "match") return fromTree(active.tree);
      if (active.kind === "loading") return "loading";
      if (active.kind === "error") return { error: active.error };
      if (archived.kind === "match") return fromTree(archived.tree);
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
        if (primaryState.kind === "match" && needsDetail(primaryState.tree)) {
          startDetail(handleChange);
        }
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
          if (
            secondaryDoneWithoutMatch ||
            (secondaryState.kind === "match" &&
              needsDetail(secondaryState.tree))
          ) {
            startDetail(handleChange);
          }
        }
      };

      const handleChange = (): void => {
        if (stopped) return;
        reconcile();
        onChange();
      };

      const stopPrimary = primary.watch(handleChange);
      const stopRelations = absolute
        ? undefined
        : onTaskRelationsChange(handleChange);
      reconcile();

      return () => {
        stopped = true;
        stopPrimary();
        stopRelations?.();
        stopSecondary?.();
        stopDetail?.();
      };
    },
  };
}
