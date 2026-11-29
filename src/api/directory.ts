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

export class AgentNotFoundError extends Error {
  readonly code = "agent_not_found" as const;
  readonly agentId: string;
  readonly host?: string;

  constructor(agentId: string, host?: string) {
    super(
      host
        ? `Agent ${agentId} is not configured on host ${host}`
        : `Agent ${agentId} is not configured`,
    );
    this.name = "AgentNotFoundError";
    this.agentId = agentId;
    this.host = host;
  }
}

export class AgentStartFailedError extends Error {
  readonly code = "agent_unavailable" as const;
  readonly agentId: string;

  constructor(agentId: string, reason: string, options?: ErrorOptions) {
    super(`Agent ${agentId} failed to start: ${reason}`, options);
    this.name = "AgentStartFailedError";
    this.agentId = agentId;
  }
}

export class AgentProbeTimeoutError extends Error {
  readonly code = "agent_probe_timeout" as const;
  readonly agentId: string;
  readonly timeoutMs: number;

  constructor(agentId: string, timeoutMs: number) {
    super(`Timed out probing agent ${agentId} after ${timeoutMs}ms`);
    this.name = "AgentProbeTimeoutError";
    this.agentId = agentId;
    this.timeoutMs = timeoutMs;
  }
}

export class AgentProbeFailedError extends Error {
  readonly code = "agent_probe_failed" as const;
  readonly agentId: string;

  constructor(agentId: string, reason: string, options?: ErrorOptions) {
    super(`Failed to probe agent ${agentId}: ${reason}`, options);
    this.name = "AgentProbeFailedError";
    this.agentId = agentId;
  }
}

export class DirectoryHostNotConfiguredError extends Error {
  readonly code = "host_not_configured" as const;
  readonly host: string;

  constructor(host: string) {
    super(`Host ${host} is not configured`);
    this.name = "DirectoryHostNotConfiguredError";
    this.host = host;
  }
}

export class DirectoryHostAuthError extends Error {
  readonly code = "host_unauthorized" as const;
  readonly host: string;
  readonly status: number;

  constructor(host: string, status: number) {
    super(`Host ${host} rejected directory request (HTTP ${status})`);
    this.name = "DirectoryHostAuthError";
    this.host = host;
    this.status = status;
  }
}

export class DirectoryHostError extends Error {
  readonly code = "host_error" as const;
  readonly host: string;
  readonly reason: string;

  constructor(host: string, reason: string, options?: ErrorOptions) {
    super(`Host ${host} directory request failed: ${reason}`, options);
    this.name = "DirectoryHostError";
    this.host = host;
    this.reason = reason;
  }
}

/**
 * Neutral directory port consumed by MCP tools. Every call carries the
 * authenticated `AgentCaller` so Core enforces the same principal/generation
 * gate as `TaskOps`.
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
