import type { ConfigOption } from "../types.ts";

export interface SystemConfigResult {
  rootTaskId: string;
  configOptions: ConfigOption[];
  cancelTimeout: number;
  recentPathsLimit: number;
  agents: Array<{ id: string }>;
  defaultAgentId: string | null;
}

export interface SystemVersionResult {
  server: string;
  agent: { name: string; version: string } | null;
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
  getConfig(): SystemConfigResult;
  getVersion(): SystemVersionResult;
  recentPaths(limit: number): RecentPathView[];
  reloadAgent(
    readInput: () => Promise<ReloadAgentBodyReadResult>,
  ): Promise<ReloadAgentResult>;
  listHosts(): HostStatusView[];
}
