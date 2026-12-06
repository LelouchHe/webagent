import type {
  ForwardGatewayError,
  ForwardHostRequestInput,
  ForwardHostResponse,
  ForwardTaskRequestInput,
  ForwardTaskResponse,
  ForwardTerminalResponse,
  TaskRoutePlan,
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

function mapForwardAttempt(
  host: string,
  attempt: ForwardHttpAttemptResult,
): { kind: "aborted" } | ForwardGatewayError | ForwardTerminalResponse {
  if (attempt.kind === "aborted") {
    return { kind: "aborted" };
  }
  if (attempt.kind === "timeout") {
    return {
      kind: "gateway_error",
      status: HTTP_STATUS.GATEWAY_TIMEOUT,
      code: "host_error",
      error: `Upstream host ${host} timed out: ${attempt.reason}`,
      host,
    };
  }
  if (attempt.kind === "network") {
    return {
      kind: "gateway_error",
      status: HTTP_STATUS.BAD_GATEWAY,
      code: "host_error",
      error: `Upstream host ${host} is unreachable: ${attempt.reason}`,
      host,
    };
  }
  if (attempt.kind === "response_too_large") {
    return {
      kind: "terminal",
      status: HTTP_STATUS.BAD_GATEWAY,
      contentType: "application/json",
      body: Buffer.from(
        JSON.stringify({
          error: "Upstream response exceeded the relay limit",
          code: "response_too_large",
        }),
      ),
    };
  }
  if (
    attempt.status === HTTP_STATUS.UNAUTHORIZED &&
    attempt.wwwAuthenticate
      ?.split(",")
      .some((challenge) => /^Bearer(?:\s|$)/i.test(challenge.trim()))
  ) {
    return {
      kind: "gateway_error",
      status: HTTP_STATUS.BAD_GATEWAY,
      code: "upstream_unauthorized",
      error: `Upstream host ${host} rejected credentials`,
      host,
    };
  }
  return {
    kind: "terminal",
    status: attempt.status,
    contentType: attempt.contentType,
    ...(attempt.cacheControl !== undefined
      ? { cacheControl: attempt.cacheControl }
      : {}),
    ...(attempt.contentDisposition !== undefined
      ? { contentDisposition: attempt.contentDisposition }
      : {}),
    ...(attempt.xContentTypeOptions !== undefined
      ? { xContentTypeOptions: attempt.xContentTypeOptions }
      : {}),
    ...(attempt.contentSecurityPolicy !== undefined
      ? { contentSecurityPolicy: attempt.contentSecurityPolicy }
      : {}),
    body: attempt.body,
  };
}

function classifyCandidateTerminal(
  host: string,
  response: ForwardTerminalResponse,
):
  | { kind: "miss" }
  | { kind: "failure"; failure: ForwardGatewayError }
  | { kind: "terminal"; response: ForwardTerminalResponse } {
  const { status, body } = response;
  if (status === HTTP_STATUS.NOT_FOUND) {
    const parsed = tryParseJsonObject(body);
    if (parsed?.code === "task_not_routed") return { kind: "miss" };
  }
  if (
    status === HTTP_STATUS.BAD_GATEWAY ||
    status === HTTP_STATUS.GATEWAY_TIMEOUT
  ) {
    const parsed = tryParseJsonObject(body);
    if (
      status === HTTP_STATUS.BAD_GATEWAY &&
      parsed?.code === "response_too_large"
    ) {
      return { kind: "terminal", response };
    }
    if (
      parsed?.code === "host_error" ||
      parsed?.code === "upstream_unauthorized"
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
              : `Upstream host ${host} returned HTTP ${status}`,
          host: typeof parsed.host === "string" ? parsed.host : host,
        },
      };
    }
  }

  return { kind: "terminal", response };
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
      options?: { allowArchivedTarget?: boolean },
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

    async forwardRequest(
      input: ForwardTaskRequestInput,
    ): Promise<ForwardTaskResponse> {
      let firstFailure: ForwardGatewayError | null = null;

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

        const mapped = mapForwardAttempt(edge.host, attempt);
        if (mapped.kind === "aborted") return mapped;
        if (mapped.kind === "gateway_error") {
          firstFailure ??= mapped;
          continue;
        }

        const classified = classifyCandidateTerminal(edge.host, mapped);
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
      return mapForwardAttempt(input.host, attempt);
    },
  };
}
