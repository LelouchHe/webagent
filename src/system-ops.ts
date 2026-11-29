import {
  createLocalAgentDirectory,
  type LocalAgentDirectory,
} from "./agent-directory.ts";
import { AgentUnavailableError } from "./agent-registry.ts";
import type {
  AgentDetailResult,
  AgentDirectoryResult,
  AgentProbeResult,
  HostStatusView,
  RecentPathView,
  ReloadAgentBodyReadResult,
  ReloadAgentResult,
  SystemConfigResult,
  SystemService,
  SystemVersionResult,
} from "./api/index.ts";
import { abbreviateHomePath } from "./home-path.ts";
import { isoFromMillis } from "./shared/time.ts";
import type { Store } from "./store/index.ts";
import {
  AgentNotReadyError,
  TaskNotFoundError,
  type TaskManager,
} from "./task/index.ts";
import { errorMessage } from "./types.ts";

export interface HostStatusSnapshot {
  name: string;
  url: string;
  state: string;
  reason?: string | null;
  since: number;
}

export interface HostStatusLister {
  list(): HostStatusSnapshot[];
}

export function projectHostStatusViews(
  hosts: readonly HostStatusSnapshot[],
): HostStatusView[] {
  return hosts.map((host) => ({
    name: host.name,
    url: host.url,
    state: host.state,
    ...(host.reason ? { reason: host.reason } : {}),
    since: isoFromMillis(host.since),
  }));
}

export interface SystemServiceDeps {
  store: Store;
  tasks?: TaskManager;
  agentIds?: readonly string[];
  agentDirectory?: LocalAgentDirectory;
  serverVersion?: string;
  cancelTimeout: number;
  recentPathsLimit: number;
  recentPathsTtlDays: number;
  hostStatusLister?: HostStatusLister;
}

export function createSystemService(deps: SystemServiceDeps): SystemService {
  const {
    store,
    tasks,
    agentIds,
    serverVersion,
    cancelTimeout,
    recentPathsLimit,
    recentPathsTtlDays,
    hostStatusLister,
  } = deps;

  const directory: LocalAgentDirectory =
    deps.agentDirectory ??
    createLocalAgentDirectory({
      agentIds: agentIds ?? [],
      agents: tasks?.agents,
    });

  return {
    listAgents(): AgentDirectoryResult {
      return directory.list();
    },

    getAgent(agentId: string): AgentDetailResult {
      return directory.get(agentId);
    },

    probeAgent(agentId: string): Promise<AgentProbeResult> {
      return directory.probe(agentId);
    },

    getConfig(): SystemConfigResult {
      return {
        rootTaskId: store.rootTaskId,
        defaultAgentId: tasks?.defaultAgentId ?? null,
        cancelTimeout,
        recentPathsLimit,
      };
    },

    getVersion(): SystemVersionResult {
      return {
        server: serverVersion ?? "unknown",
      };
    },

    recentPaths(limit: number): RecentPathView[] {
      const paths = store.listRecentPaths({
        limit: isNaN(limit) ? 0 : limit,
        ttlDays: recentPathsTtlDays,
      });
      return paths.map((entry) => ({
        cwd: entry.cwd,
        lastUsedAt: isoFromMillis(entry.last_used_at),
        cwdDisplay: abbreviateHomePath(entry.cwd),
      }));
    },

    async reloadAgent(
      readInput: () => Promise<ReloadAgentBodyReadResult>,
    ): Promise<ReloadAgentResult> {
      if (!tasks) return { kind: "manager_unavailable" };
      const parsed = await readInput();
      if (parsed.kind === "invalid_json") {
        return { kind: "invalid_input", message: "Invalid JSON" };
      }
      if (parsed.kind === "invalid_input") {
        return { kind: "invalid_input", message: parsed.message };
      }
      const taskId = parsed.taskId;
      if (taskId && !store.hasBinding(taskId)) {
        return { kind: "no_binding" };
      }
      try {
        await tasks.reloadAgent(taskId);
        return { kind: "ok" };
      } catch (err: unknown) {
        if (err instanceof TaskNotFoundError) {
          return { kind: "not_found", message: err.message };
        }
        if (
          err instanceof AgentUnavailableError ||
          err instanceof AgentNotReadyError
        ) {
          return { kind: "agent_not_ready" };
        }
        if (err instanceof Error && err.message === "Already reloading") {
          return { kind: "already_reloading", message: err.message };
        }
        return { kind: "failed", message: errorMessage(err) };
      }
    },

    listHosts(): HostStatusView[] {
      return projectHostStatusViews(hostStatusLister?.list() ?? []);
    },
  };
}
