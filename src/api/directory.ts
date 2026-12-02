import type {
  AgentDetailResponse,
  AgentDirectoryEntry,
  AgentDirectoryResponse,
  AgentProbeResponse,
  HostStatusEntry,
} from "../contracts/index.ts";
import { HTTP_STATUS } from "../http-status.ts";
import type { AgentCaller } from "./tasks.ts";

export type {
  AgentDetailResponse,
  AgentDirectoryEntry,
  AgentDirectoryResponse,
  AgentProbeResponse,
  HostStatusEntry,
};

export type OwnerDirectoryErrorCode =
  | "agent_not_found"
  | "agent_unavailable"
  | "agent_probe_timeout"
  | "agent_probe_failed";

export const OWNER_DIRECTORY_ERROR_STATUS: Readonly<
  Record<OwnerDirectoryErrorCode, number>
> = Object.freeze({
  agent_not_found: HTTP_STATUS.NOT_FOUND,
  agent_unavailable: HTTP_STATUS.SERVICE_UNAVAILABLE,
  agent_probe_timeout: HTTP_STATUS.GATEWAY_TIMEOUT,
  agent_probe_failed: HTTP_STATUS.BAD_GATEWAY,
});

export type DirectoryErrorCode =
  | OwnerDirectoryErrorCode
  | "host_not_configured"
  | "host_unauthorized"
  | "host_error";

export class DirectoryError extends Error {
  readonly code: DirectoryErrorCode;

  constructor(
    code: DirectoryErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "DirectoryError";
    this.code = code;
  }
}

/**
 * Neutral directory port consumed by MCP tools. Every call carries the
 * authenticated `AgentCaller` so the same principal/generation gate as
 * `TaskOps` is enforced.
 */
export interface DirectoryOps {
  listAgents(
    caller: AgentCaller,
    host?: string,
  ): Promise<AgentDirectoryResponse>;
  getAgent(
    caller: AgentCaller,
    agentId: string,
    host?: string,
  ): Promise<AgentDetailResponse>;
  probeAgent(
    caller: AgentCaller,
    agentId: string,
    host?: string,
  ): Promise<AgentProbeResponse>;
  listHosts(caller: AgentCaller): Promise<HostStatusEntry[]>;
}
