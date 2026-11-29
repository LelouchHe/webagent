import {
  DirectoryError,
  type AgentDetailResponse,
  type AgentDirectoryResponse,
  type AgentProbeResponse,
} from "../../api/index.ts";
import {
  AgentDetailResponseSchema,
  AgentDirectoryResponseSchema,
  AgentProbeResponseSchema,
} from "../../contracts/index.ts";
import { HTTP_STATUS } from "../../http-status.ts";
import type { SyncRequestResult } from "../../shared/sync/index.ts";
import { errorMessage } from "../../types.ts";

/** Format an HTTP error body or fallback status into a diagnostic string. */
export function responseError(body: unknown, status: number): string {
  return body &&
    typeof body === "object" &&
    typeof (body as { error?: unknown }).error === "string"
    ? (body as { error: string }).error
    : `HTTP ${status}`;
}

function hostError(host: string, reason: string, cause?: unknown): never {
  throw new DirectoryError(
    "host_error",
    `Host ${host} directory request failed: ${reason}`,
    { host, reason, cause },
  );
}

function unwrapDirectoryOutcome(
  host: string,
  outcome: SyncRequestResult<unknown>,
  agentId?: string,
): unknown {
  if (outcome.kind === "rejected") {
    if (
      outcome.status === HTTP_STATUS.UNAUTHORIZED ||
      outcome.status === HTTP_STATUS.FORBIDDEN
    ) {
      throw new DirectoryError(
        "host_unauthorized",
        `Host ${host} rejected directory request (HTTP ${outcome.status})`,
        { host, status: outcome.status },
      );
    }
    if (agentId !== undefined && outcome.status === HTTP_STATUS.NOT_FOUND) {
      throw new DirectoryError(
        "agent_not_found",
        `Agent ${agentId} is not configured on host ${host}`,
        { agentId, host },
      );
    }
    hostError(host, responseError(outcome.body, outcome.status));
  }
  if (outcome.kind !== "success") {
    const reason =
      outcome.kind === "unknown"
        ? outcome.status !== undefined
          ? responseError(outcome.body, outcome.status)
          : errorMessage(outcome.error)
        : "request_not_sent";
    hostError(
      host,
      reason,
      outcome.kind === "unknown" ? outcome.error : undefined,
    );
  }
  if (outcome.status !== HTTP_STATUS.OK) {
    hostError(host, "invalid_response");
  }
  return outcome.body;
}

export function decodeRemoteAgentList(
  host: string,
  outcome: SyncRequestResult<unknown>,
): AgentDirectoryResponse {
  const parsed = AgentDirectoryResponseSchema.safeParse(
    unwrapDirectoryOutcome(host, outcome),
  );
  if (!parsed.success) hostError(host, "invalid_response");
  return parsed.data;
}

export function decodeRemoteAgentDetail(
  host: string,
  agentId: string,
  outcome: SyncRequestResult<unknown>,
): AgentDetailResponse {
  const parsed = AgentDetailResponseSchema.safeParse(
    unwrapDirectoryOutcome(host, outcome, agentId),
  );
  if (!parsed.success || parsed.data.id !== agentId) {
    hostError(host, "invalid_response");
  }
  return parsed.data;
}

export function decodeRemoteAgentProbe(
  host: string,
  agentId: string,
  outcome: SyncRequestResult<unknown>,
): AgentProbeResponse {
  const parsed = AgentProbeResponseSchema.safeParse(
    unwrapDirectoryOutcome(host, outcome, agentId),
  );
  if (!parsed.success || parsed.data.id !== agentId) {
    hostError(host, "invalid_response");
  }
  return parsed.data;
}
