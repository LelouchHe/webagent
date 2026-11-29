import type {
  AgentDetailResponse,
  AgentDirectoryEntry,
  AgentDirectoryResponse,
  AgentProbeResponse,
  HostStatusEntry,
} from "../contracts/index.ts";
import type { AgentCaller } from "./tasks.ts";

export type {
  AgentDetailResponse,
  AgentDirectoryEntry,
  AgentDirectoryResponse,
  AgentProbeResponse,
  HostStatusEntry,
};

export type DirectoryErrorCode =
  | "agent_not_found"
  | "agent_unavailable"
  | "agent_probe_timeout"
  | "agent_probe_failed"
  | "host_not_configured"
  | "host_unauthorized"
  | "host_error";

export interface DirectoryErrorDetails {
  agentId?: string;
  host?: string;
  status?: number;
  reason?: string;
  timeoutMs?: number;
  cause?: unknown;
}

export class DirectoryError extends Error {
  readonly code: DirectoryErrorCode;
  readonly agentId?: string;
  readonly host?: string;
  readonly status?: number;
  readonly reason?: string;
  readonly timeoutMs?: number;

  constructor(
    code: DirectoryErrorCode,
    message: string,
    details: DirectoryErrorDetails = {},
  ) {
    super(
      message,
      details.cause !== undefined ? { cause: details.cause } : undefined,
    );
    this.name = "DirectoryError";
    this.code = code;
    this.agentId = details.agentId;
    this.host = details.host;
    this.status = details.status;
    this.reason = details.reason;
    this.timeoutMs = details.timeoutMs;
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
