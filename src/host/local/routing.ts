import type { TaskRoutingEdge, TaskRoutingScope } from "../../api/index.ts";
import type { Store } from "../../store/index.ts";

export type LocalRouteTarget =
  | { readonly kind: "local" }
  | { readonly kind: "miss" }
  | { readonly kind: "edges"; readonly edges: readonly TaskRoutingEdge[] };

export interface LocalTaskRoutingPort {
  resolveTarget(
    taskId: string,
    scope: TaskRoutingScope,
    options?: { allowArchivedTarget?: boolean },
  ): LocalRouteTarget;
  hasCandidateEdges(scope: TaskRoutingScope): boolean;
}

/**
 * True when `taskId` is live locally and reachable downward from `rootTaskId`
 * along live `parent_id` links. Callers must verify `rootTaskId` is live once
 * before calling so edge loops do not re-read the scope root per edge.
 */
export function isTaskInLiveSubtree(
  store: Pick<Store, "getTask">,
  taskId: string,
  rootTaskId: string,
): boolean {
  let current = store.getTask(taskId);
  const seen = new Set<string>();
  while (current) {
    if (current.id === rootTaskId) return true;
    if (current.parent_id === null) return false;
    if (seen.has(current.id)) return false;
    seen.add(current.id);
    current = store.getTask(current.parent_id);
  }
  return false;
}

export function createLocalTaskRouting(deps: {
  store: Pick<Store, "getTask" | "getLatestArchiveFact" | "listRemoteChildren">;
}): LocalTaskRoutingPort {
  const { store } = deps;

  return {
    resolveTarget(
      taskId: string,
      scope: TaskRoutingScope,
      options?: { allowArchivedTarget?: boolean },
    ): LocalRouteTarget {
      // Narrow scope first: an absent or tombstoned scope root yields an empty
      // scope and an immediate miss before inspecting local hits or edges.
      if (scope.kind === "subtree") {
        if (!store.getTask(scope.rootTaskId)) {
          return { kind: "miss" };
        }
        if (taskId === scope.rootTaskId) {
          return { kind: "local" };
        }
      }

      const inLiveScope = (localTaskId: string): boolean =>
        scope.kind === "all"
          ? store.getTask(localTaskId) !== undefined
          : isTaskInLiveSubtree(store, localTaskId, scope.rootTaskId);
      const isRestorableInScope = (localTaskId: string): boolean => {
        if (scope.kind !== "subtree" || options?.allowArchivedTarget !== true) {
          return false;
        }
        const task = store.getTask(localTaskId);
        if (task?.parent_id !== null) return false;
        const originalParentId =
          store.getLatestArchiveFact(localTaskId)?.originalParentId ?? null;
        return (
          originalParentId !== null &&
          isTaskInLiveSubtree(store, originalParentId, scope.rootTaskId)
        );
      };

      if (inLiveScope(taskId) || isRestorableInScope(taskId)) {
        return { kind: "local" };
      }

      const edges: TaskRoutingEdge[] = [];
      for (const link of store.listRemoteChildren()) {
        if (!inLiveScope(link.local_task_id)) continue;
        edges.push({
          host: link.remote_host,
          remoteTaskId: link.remote_task_id,
          localParentTaskId: link.local_task_id,
        });
      }

      if (edges.length === 0) {
        return { kind: "miss" };
      }
      return { kind: "edges", edges };
    },

    hasCandidateEdges(scope: TaskRoutingScope): boolean {
      if (scope.kind === "subtree" && !store.getTask(scope.rootTaskId)) {
        return false;
      }
      const inScope = (localTaskId: string): boolean =>
        scope.kind === "all"
          ? store.getTask(localTaskId) !== undefined
          : isTaskInLiveSubtree(store, localTaskId, scope.rootTaskId);
      return store
        .listRemoteChildren()
        .some((link) => inScope(link.local_task_id));
    },
  };
}
