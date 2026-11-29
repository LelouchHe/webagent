import {
  DirectoryError,
  OWNER_DIRECTORY_ERROR_STATUS,
  type AgentDetailResponse,
  type AgentDirectoryResponse,
  type AgentProbeResponse,
  type OwnerDirectoryErrorCode,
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

function parseOwnerDirectoryError(
  body: unknown,
  status: number,
): { code: OwnerDirectoryErrorCode; message: string } | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const { code, error } = body as { code?: unknown; error?: unknown };
  if (typeof code !== "string" || typeof error !== "string" || !error) {
    return null;
  }
  if (!Object.hasOwn(OWNER_DIRECTORY_ERROR_STATUS, code)) return null;
  const ownerCode = code as OwnerDirectoryErrorCode;
  if (OWNER_DIRECTORY_ERROR_STATUS[ownerCode] !== status) return null;
  return { code: ownerCode, message: error };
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
    const ownerErr = parseOwnerDirectoryError(outcome.body, outcome.status);
    if (ownerErr !== null) {
      throw new DirectoryError(
        ownerErr.code,
        `Host ${host}: ${ownerErr.message}`,
      );
    }
    hostError(host, responseError(outcome.body, outcome.status));
  }
  if (outcome.kind !== "success") {
    if (outcome.kind === "unknown" && outcome.status !== undefined) {
      const ownerErr = parseOwnerDirectoryError(outcome.body, outcome.status);
      if (ownerErr !== null) {
        throw new DirectoryError(
          ownerErr.code,
          `Host ${host}: ${ownerErr.message}`,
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
    unwrapDirectoryOutcome(host, outcome),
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
    unwrapDirectoryOutcome(host, outcome),
  );
  if (!parsed.success || parsed.data.id !== agentId) {
    hostError(host, "invalid_response");
  }
  return parsed.data;
}
