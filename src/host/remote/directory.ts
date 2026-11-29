import {
  DirectoryError,
  type AgentDetailResponse,
  type AgentDirectoryResponse,
  type AgentProbeResponse,
  type DirectoryErrorCode,
} from "../../api/index.ts";
import {
  AgentDetailResponseSchema,
  AgentDirectoryResponseSchema,
  AgentProbeResponseSchema,
} from "../../contracts/index.ts";
import { HTTP_STATUS } from "../../http-status.ts";
import type { SyncRequestResult } from "../../shared/sync/index.ts";
import { errorMessage } from "../../types.ts";

const OWNER_DIRECTORY_CODES: ReadonlySet<DirectoryErrorCode> = new Set([
  "agent_not_found",
  "agent_unavailable",
  "agent_probe_timeout",
  "agent_probe_failed",
]);

/** Format an HTTP error body or fallback status into a diagnostic string. */
export function responseError(body: unknown, status: number): string {
  return body &&
    typeof body === "object" &&
    typeof (body as { error?: unknown }).error === "string"
    ? (body as { error: string }).error
    : `HTTP ${status}`;
}

function ownerDirectoryCode(body: unknown): DirectoryErrorCode | null {
  if (!body || typeof body !== "object") return null;
  const code = (body as { code?: unknown }).code;
  return typeof code === "string" &&
    OWNER_DIRECTORY_CODES.has(code as DirectoryErrorCode)
    ? (code as DirectoryErrorCode)
    : null;
}

function hostError(host: string, reason: string, cause?: unknown): never {
  throw new DirectoryError(
    "host_error",
    `Host ${host} directory request failed: ${reason}`,
    cause !== undefined ? { cause } : undefined,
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
      );
    }
    const ownerCode = ownerDirectoryCode(outcome.body);
    if (ownerCode !== null) {
      throw new DirectoryError(
        ownerCode,
        `Host ${host}: ${responseError(outcome.body, outcome.status)}`,
      );
    }
    if (agentId !== undefined && outcome.status === HTTP_STATUS.NOT_FOUND) {
      throw new DirectoryError(
        "agent_not_found",
        `Agent ${agentId} is not configured on host ${host}`,
      );
    }
    hostError(host, responseError(outcome.body, outcome.status));
  }
  if (outcome.kind !== "success") {
    if (outcome.kind === "unknown" && outcome.status !== undefined) {
      const ownerCode = ownerDirectoryCode(outcome.body);
      if (ownerCode !== null) {
        throw new DirectoryError(
          ownerCode,
          `Host ${host}: ${responseError(outcome.body, outcome.status)}`,
        );
      }
      hostError(host, responseError(outcome.body, outcome.status));
    }
    const reason =
      outcome.kind === "unknown"
        ? errorMessage(outcome.error)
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
