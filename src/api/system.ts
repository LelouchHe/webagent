import type {
  AgentDetailResponse,
  AgentDirectoryEntry,
  AgentDirectoryResponse,
  AgentProbeResponse,
  HostStatusEntry,
  RecentPathEntry,
  SystemConfigResponse,
  SystemVersionResponse,
} from "../contracts/index.ts";

export type { AgentDirectoryEntry };
export type AgentDirectoryResult = AgentDirectoryResponse;
export type AgentDetailResult = AgentDetailResponse;
export type AgentProbeResult = AgentProbeResponse;
export type SystemConfigResult = SystemConfigResponse;
export type SystemVersionResult = SystemVersionResponse;
export type RecentPathView = RecentPathEntry;
export type HostStatusView = HostStatusEntry;

export type ReloadAgentBodyReadResult =
  | { kind: "ok"; taskId?: string }
  | { kind: "invalid_json" }
  | { kind: "invalid_input"; message: string };

export type ReloadAgentResult =
  | { kind: "ok" }
  | { kind: "manager_unavailable" }
  | { kind: "invalid_input"; message: string }
  | { kind: "no_binding" }
  | { kind: "not_found"; message: string }
  | { kind: "agent_not_ready" }
  | { kind: "already_reloading"; message: string }
  | { kind: "failed"; message: string };

export interface SystemService {
  listAgents(): AgentDirectoryResult;
  getAgent(agentId: string): AgentDetailResult;
  probeAgent(agentId: string): Promise<AgentProbeResult>;
  getConfig(): SystemConfigResult;
  getVersion(): SystemVersionResult;
  recentPaths(limit: number): RecentPathView[];
  reloadAgent(
    readInput: () => Promise<ReloadAgentBodyReadResult>,
  ): Promise<ReloadAgentResult>;
  listHosts(): HostStatusView[];
}
