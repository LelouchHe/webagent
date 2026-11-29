export interface AgentDirectoryEntry {
  id: string;
  info: { name: string; version: string } | null;
}

export interface AgentDirectoryResult {
  defaultAgentId: string | null;
  agents: AgentDirectoryEntry[];
}

export interface SystemConfigResult {
  rootTaskId: string;
  defaultAgentId: string | null;
  cancelTimeout: number;
  recentPathsLimit: number;
}

export interface SystemVersionResult {
  server: string;
}

export interface RecentPathView {
  cwd: string;
  last_used_at: string;
  cwdDisplay: string;
}

export interface HostStatusView {
  name: string;
  url: string;
  state: string;
  reason?: string;
  since: string;
}

export type ReloadAgentBodyReadResult =
  { kind: "ok"; taskId?: unknown } | { kind: "invalid_json" };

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
  getConfig(): SystemConfigResult;
  getVersion(): SystemVersionResult;
  recentPaths(limit: number): RecentPathView[];
  reloadAgent(
    readInput: () => Promise<ReloadAgentBodyReadResult>,
  ): Promise<ReloadAgentResult>;
  listHosts(): HostStatusView[];
}
