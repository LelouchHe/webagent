import type {
  ForwardHostRequestInput,
  ForwardHostResponse,
  ForwardTaskRequestInput,
  ForwardTaskResponse,
  TaskRoutePlan,
  TaskRoutePlanOptions,
  TaskRoutingEdge,
  TaskRoutingPort,
  TaskRoutingScope,
} from "../api/index.ts";
import { HTTP_STATUS } from "../http-status.ts";
import type { LocalTaskRoutingPort } from "./local/routing.ts";
import type {
  ForwardHttpAttemptInput,
  ForwardHttpAttemptResult,
} from "./remote/forward.ts";

export interface RemoteForwardTransport {
  hasHost?: (host: string) => boolean;
  forwardHttpRequest?: (
    host: string,
    input: ForwardHttpAttemptInput,
  ) => Promise<ForwardHttpAttemptResult>;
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
  cacheControl: string | undefined,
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
    response: {
      kind: "terminal",
      status,
      contentType,
      ...(cacheControl !== undefined ? { cacheControl } : {}),
      body,
    },
  };
}

export function createTaskRouter(deps: {
  local: LocalTaskRoutingPort;
  remote?: RemoteForwardTransport;
}): TaskRoutingPort {
  const { local, remote } = deps;

  return {
    planRoute(
      taskId: string,
      scope: TaskRoutingScope,
      options?: TaskRoutePlanOptions,
    ): TaskRoutePlan {
      const target = local.resolveTarget(taskId, scope, options);
      if (target.kind === "local" || target.kind === "miss") {
        return target;
      }

      // Direct child fast path only selects among candidate edges within scope.
      const direct = target.edges.find((edge) => edge.remoteTaskId === taskId);
      if (direct) {
        return { kind: "forward", edges: [direct] };
      }

      return { kind: "forward", edges: target.edges };
    },

    hasCandidateEdges(scope: TaskRoutingScope): boolean {
      return local.hasCandidateEdges(scope);
    },

    rootTaskId(): string {
      return local.rootTaskId();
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
          attempt.cacheControl,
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

    async forwardToHost(
      input: ForwardHostRequestInput,
    ): Promise<ForwardHostResponse> {
      if (input.signal?.aborted) {
        return { kind: "aborted" };
      }
      if (!remote?.forwardHttpRequest || !remote.hasHost?.(input.host)) {
        return { kind: "host_not_configured", host: input.host };
      }

      const attempt = await remote.forwardHttpRequest(input.host, {
        method: input.method,
        path: input.url,
        clientOpId: null,
        signal: input.signal,
      });

      if (attempt.kind === "aborted") {
        return { kind: "aborted" };
      }
      if (attempt.kind === "timeout") {
        return {
          kind: "gateway_error",
          status: HTTP_STATUS.GATEWAY_TIMEOUT,
          code: "host_error",
          error: `Upstream host ${input.host} timed out: ${attempt.reason}`,
          host: input.host,
        };
      }
      if (attempt.kind === "network") {
        return {
          kind: "gateway_error",
          status: HTTP_STATUS.BAD_GATEWAY,
          code: "host_error",
          error: `Upstream host ${input.host} is unreachable: ${attempt.reason}`,
          host: input.host,
        };
      }
      if (attempt.status === HTTP_STATUS.UNAUTHORIZED) {
        return {
          kind: "gateway_error",
          status: HTTP_STATUS.BAD_GATEWAY,
          code: "upstream_unauthorized",
          error: `Upstream host ${input.host} rejected credentials`,
          host: input.host,
        };
      }
      return {
        kind: "terminal",
        status: attempt.status,
        contentType: attempt.contentType,
        ...(attempt.cacheControl !== undefined
          ? { cacheControl: attempt.cacheControl }
          : {}),
        body: attempt.body,
      };
    },
  };
}
