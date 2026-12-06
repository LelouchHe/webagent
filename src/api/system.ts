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

/** An agent whose process a reload restarted, as it reported itself. */
export interface ReloadedAgentView {
  agentId: string;
  name: string;
  version: string;
}

export type ReloadAgentResult =
  | { kind: "ok"; agents: ReloadedAgentView[] }
  | { kind: "manager_unavailable" }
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
  reloadAgent(taskId?: string): Promise<ReloadAgentResult>;
  listHosts(): HostStatusView[];
}
