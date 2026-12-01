import type { RemoteChildEdgeChange, Store } from "../../store/index.ts";
import { isTaskInLiveSubtree } from "./routing.ts";

export interface RemoteChildEdge {
  readonly host: string;
  readonly remoteTaskId: string;
  readonly localParentTaskId: string;
}

export type { RemoteChildEdgeChange };

export interface LocalSseFacts {
  /** True when `taskId` is a live local task (excludes tombstones). */
  isLiveLocalTask(taskId: string): boolean;
  /** True when `taskId` belongs to this instance (including tombstones). */
  isLocalTask(taskId: string): boolean;
  /**
   * True when `taskId` is a live local task and `scopeTaskId` is `taskId` or a
   * live ancestor of `taskId`.
   */
  isTaskInSubtree(taskId: string, scopeTaskId: string): boolean;
  /** Current remote child edges (`remote_tasks` rows with role `child`). */
  listRemoteChildEdges(): RemoteChildEdge[];
  /** Observe post-commit additions and removals of remote child edges. */
  onRemoteChildEdgesCommitted(
    observer: (changes: readonly RemoteChildEdgeChange[]) => void,
  ): () => void;
}

export function createLocalSseFacts(deps: {
  store: Pick<
    Store,
    | "getTask"
    | "getTaskIncludingDeleted"
    | "listRemoteChildren"
    | "onRemoteChildEdgesCommitted"
  >;
}): LocalSseFacts {
  const { store } = deps;
  return {
    isLiveLocalTask(taskId: string): boolean {
      return store.getTask(taskId) !== undefined;
    },
    isLocalTask(taskId: string): boolean {
      return store.getTaskIncludingDeleted(taskId) !== undefined;
    },
    isTaskInSubtree(taskId: string, scopeTaskId: string): boolean {
      return isTaskInLiveSubtree(store, taskId, scopeTaskId);
    },
    listRemoteChildEdges(): RemoteChildEdge[] {
      return store.listRemoteChildren().map((row) => ({
        host: row.remote_host,
        remoteTaskId: row.remote_task_id,
        localParentTaskId: row.local_task_id,
      }));
    },
    onRemoteChildEdgesCommitted(
      observer: (changes: readonly RemoteChildEdgeChange[]) => void,
    ): () => void {
      return store.onRemoteChildEdgesCommitted(observer);
    },
  };
}
