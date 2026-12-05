import type { Store } from "../../store/index.ts";
import type { LinkedTaskRoot, SseRelationFacts } from "../../sse-manager.ts";

export interface RemoteChildEdge {
  readonly host: string;
  readonly remoteTaskId: string;
  readonly localParentTaskId: string;
}

export interface LocalSseFacts extends SseRelationFacts {
  /** Current remote child edges pointing to a specific peer host. */
  listRemoteChildEdgesForHost(host: string): RemoteChildEdge[];
  /** Resolve a direct remote child edge `(host, remoteTaskId)` to its local parent task id. */
  resolveRemoteChildParent(host: string, remoteTaskId: string): string | null;
}

export function createLocalSseFacts(deps: {
  store: Pick<
    Store,
    | "getTask"
    | "getExternalParentLink"
    | "listRemoteChildren"
    | "getRemoteChild"
  >;
}): LocalSseFacts {
  const { store } = deps;
  return {
    resolveLinkedTaskRoot(taskId: string): LinkedTaskRoot | null {
      let current = store.getTask(taskId);
      if (!current) return null;
      const seen = new Set<string>();
      while (current.parent_id !== null) {
        if (seen.has(current.id)) return null;
        seen.add(current.id);
        const parent = store.getTask(current.parent_id);
        if (!parent) return null;
        current = parent;
      }
      const link = store.getExternalParentLink(current.id);
      if (!link) return null;
      return { root: current.id, remoteHost: link.remote_host };
    },
    listRemoteChildEdgesForHost(host: string): RemoteChildEdge[] {
      return store
        .listRemoteChildren()
        .filter((row) => row.remote_host === host)
        .map((row) => ({
          host: row.remote_host,
          remoteTaskId: row.remote_task_id,
          localParentTaskId: row.local_task_id,
        }));
    },
    resolveRemoteChildParent(
      host: string,
      remoteTaskId: string,
    ): string | null {
      return store.getRemoteChild(host, remoteTaskId)?.local_task_id ?? null;
    },
  };
}
