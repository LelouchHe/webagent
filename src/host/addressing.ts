import type {
  ForwardTaskRequestInput,
  ForwardTaskResponse,
  TaskRoutePlan,
  TaskRoutePlanOptions,
  TaskRoutingEdge,
  TaskRoutingPort,
  TaskRoutingScope,
} from "../api/index.ts";
import { HTTP_STATUS } from "../http-status.ts";
import type { Store } from "../store/index.ts";
import type {
  ForwardHttpAttemptInput,
  ForwardHttpAttemptResult,
} from "./remote/forward.ts";

export interface RemoteForwardTransport {
  forwardHttpRequest?: (
    host: string,
    input: ForwardHttpAttemptInput,
  ) => Promise<ForwardHttpAttemptResult>;
}

/**
 * True when `taskId` is live locally and reachable downward from `rootTaskId`
 * along live `parent_id` links. Callers must verify `rootTaskId` is live once
 * before calling so edge loops do not re-read the scope root per edge.
 */
function isTaskInLiveSubtree(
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

function tryParseJsonObject(body: Buffer): Record<string, unknown> | undefined {
  if (body.length === 0) return undefined;
  try {
    const parsed: unknown = JSON.parse(body.toString("utf-8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

type GatewayFailure = Extract<ForwardTaskResponse, { kind: "gateway_error" }>;

function classifyForwardResponse(
  edge: TaskRoutingEdge,
  status: number,
  contentType: string,
  body: Buffer,
):
  | { kind: "miss" }
  | { kind: "failure"; failure: GatewayFailure }
  | {
      kind: "terminal";
      response: Extract<ForwardTaskResponse, { kind: "terminal" }>;
    } {
  if (status === HTTP_STATUS.UNAUTHORIZED) {
    return {
      kind: "failure",
      failure: {
        kind: "gateway_error",
        status: HTTP_STATUS.BAD_GATEWAY,
        code: "upstream_unauthorized",
        error: `Upstream host ${edge.host} rejected credentials`,
        host: edge.host,
      },
    };
  }

  const parsed = tryParseJsonObject(body);
  if (status === HTTP_STATUS.NOT_FOUND && parsed?.code === "task_not_routed") {
    return { kind: "miss" };
  }

  if (
    (status === HTTP_STATUS.BAD_GATEWAY ||
      status === HTTP_STATUS.GATEWAY_TIMEOUT) &&
    (parsed?.code === "host_error" || parsed?.code === "upstream_unauthorized")
  ) {
    return {
      kind: "failure",
      failure: {
        kind: "gateway_error",
        status:
          status === HTTP_STATUS.GATEWAY_TIMEOUT
            ? HTTP_STATUS.GATEWAY_TIMEOUT
            : HTTP_STATUS.BAD_GATEWAY,
        code: parsed.code,
        error:
          typeof parsed.error === "string"
            ? parsed.error
            : `Upstream host ${edge.host} returned HTTP ${status}`,
        host: typeof parsed.host === "string" ? parsed.host : edge.host,
      },
    };
  }

  return {
    kind: "terminal",
    response: { kind: "terminal", status, contentType, body },
  };
}

export function createTaskRouter(deps: {
  store: Pick<
    Store,
    "getTask" | "getTaskIncludingDeleted" | "listRemoteChildren" | "rootTaskId"
  >;
  remote?: RemoteForwardTransport;
}): TaskRoutingPort {
  const { store, remote } = deps;

  return {
    planRoute(
      taskId: string,
      scope: TaskRoutingScope,
      options?: TaskRoutePlanOptions,
    ): TaskRoutePlan {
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

      const inScope = (localTaskId: string): boolean =>
        scope.kind === "all"
          ? store.getTask(localTaskId) !== undefined
          : isTaskInLiveSubtree(store, localTaskId, scope.rootTaskId);

      if (scope.kind === "all" && options?.treatUnscopedTombstoneAsLocal) {
        if (store.getTaskIncludingDeleted(taskId) !== undefined) {
          return { kind: "local" };
        }
      } else if (inScope(taskId)) {
        return { kind: "local" };
      }

      const candidateEdges: TaskRoutingEdge[] = [];
      for (const link of store.listRemoteChildren()) {
        if (!inScope(link.local_task_id)) continue;
        candidateEdges.push({
          host: link.remote_host,
          remoteTaskId: link.remote_task_id,
          localParentTaskId: link.local_task_id,
        });
      }

      if (candidateEdges.length === 0) {
        return { kind: "miss" };
      }

      // Direct child fast path only selects among candidate edges within scope.
      const direct = candidateEdges.find(
        (edge) => edge.remoteTaskId === taskId,
      );
      if (direct) {
        return { kind: "forward", edges: [direct] };
      }

      return { kind: "forward", edges: candidateEdges };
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

    rootTaskId(): string {
      return store.rootTaskId;
    },

    async forwardRequest(
      input: ForwardTaskRequestInput,
    ): Promise<ForwardTaskResponse> {
      let firstFailure: GatewayFailure | null = null;

      for (const edge of input.edges) {
        if (input.signal?.aborted) {
          return { kind: "aborted" };
        }
        if (!remote?.forwardHttpRequest) {
          firstFailure ??= {
            kind: "gateway_error",
            status: HTTP_STATUS.BAD_GATEWAY,
            code: "host_error",
            error: `Host "${edge.host}" is not configured`,
            host: edge.host,
          };
          continue;
        }

        const attempt = await remote.forwardHttpRequest(edge.host, {
          method: input.method,
          path: input.url,
          body: input.body,
          contentType: input.contentType,
          parentsScope: edge.remoteTaskId,
          clientOpId: input.clientOpId,
          signal: input.signal,
        });

        if (attempt.kind === "aborted") {
          return { kind: "aborted" };
        }
        if (attempt.kind === "timeout") {
          firstFailure ??= {
            kind: "gateway_error",
            status: HTTP_STATUS.GATEWAY_TIMEOUT,
            code: "host_error",
            error: `Upstream host ${edge.host} timed out: ${attempt.reason}`,
            host: edge.host,
          };
          continue;
        }
        if (attempt.kind === "network") {
          firstFailure ??= {
            kind: "gateway_error",
            status: HTTP_STATUS.BAD_GATEWAY,
            code: "host_error",
            error: `Upstream host ${edge.host} is unreachable: ${attempt.reason}`,
            host: edge.host,
          };
          continue;
        }

        const classified = classifyForwardResponse(
          edge,
          attempt.status,
          attempt.contentType,
          attempt.body,
        );
        if (classified.kind === "miss") continue;
        if (classified.kind === "failure") {
          firstFailure ??= classified.failure;
          continue;
        }
        return classified.response;
      }

      if (firstFailure) {
        return firstFailure;
      }
      return { kind: "miss" };
    },
  };
}
