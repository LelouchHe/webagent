import {
  AgentNotFoundError,
  DirectoryHostAuthError,
  DirectoryHostError,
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

function responseError(body: unknown, status: number): string {
  return body &&
    typeof body === "object" &&
    typeof (body as { error?: unknown }).error === "string"
    ? (body as { error: string }).error
    : `HTTP ${status}`;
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
      throw new DirectoryHostAuthError(host, outcome.status);
    }
    if (agentId !== undefined && outcome.status === HTTP_STATUS.NOT_FOUND) {
      throw new AgentNotFoundError(agentId, host);
    }
    throw new DirectoryHostError(
      host,
      responseError(outcome.body, outcome.status),
    );
  }
  if (outcome.kind !== "success") {
    const reason =
      outcome.kind === "unknown"
        ? outcome.error
          ? errorMessage(outcome.error)
          : outcome.status !== undefined
            ? `HTTP ${outcome.status}`
            : "request_failed"
        : "request_not_sent";
    throw new DirectoryHostError(host, reason, {
      cause: outcome.kind === "unknown" ? outcome.error : undefined,
    });
  }
  if (outcome.status !== HTTP_STATUS.OK) {
    throw new DirectoryHostError(host, "invalid_response");
  }
  return outcome.body;
}

export function decodeRemoteAgentList(
  host: string,
  outcome: SyncRequestResult<unknown>,
): AgentDirectoryResponse {
  const body = unwrapDirectoryOutcome(host, outcome);
  const parsed = AgentDirectoryResponseSchema.safeParse(body);
  if (!parsed.success) {
    throw new DirectoryHostError(host, "invalid_response");
  }
  return parsed.data;
}

export function decodeRemoteAgentDetail(
  host: string,
  agentId: string,
  outcome: SyncRequestResult<unknown>,
): AgentDetailResponse {
  const body = unwrapDirectoryOutcome(host, outcome, agentId);
  const parsed = AgentDetailResponseSchema.safeParse(body);
  if (!parsed.success || parsed.data.id !== agentId) {
    throw new DirectoryHostError(host, "invalid_response");
  }
  return parsed.data;
}

export function decodeRemoteAgentProbe(
  host: string,
  agentId: string,
  outcome: SyncRequestResult<unknown>,
): AgentProbeResponse {
  const body = unwrapDirectoryOutcome(host, outcome, agentId);
  const parsed = AgentProbeResponseSchema.safeParse(body);
  if (!parsed.success || parsed.data.id !== agentId) {
    throw new DirectoryHostError(host, "invalid_response");
  }
  return parsed.data;
}
