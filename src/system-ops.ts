import { AgentUnavailableError } from "./agent-registry.ts";
import type {
  HostStatusView,
  RecentPathView,
  ReloadAgentBodyReadResult,
  ReloadAgentResult,
  SystemConfigResult,
  SystemService,
  SystemVersionResult,
} from "./api/system.ts";
import { abbreviateHomePath } from "./home-path.ts";
import { isoFromMillis } from "./shared/time.ts";
import type { Store } from "./store/index.ts";
import {
  AgentNotReadyError,
  TaskNotFoundError,
  type TaskManager,
} from "./task/index.ts";
import { errorMessage } from "./types.ts";

export interface HostStatusLister {
  list(): Array<{
    name: string;
    url: string;
    state: string;
    reason?: string | null;
    since: number;
  }>;
}

export interface SystemServiceDeps {
  store: Store;
  tasks?: TaskManager;
  agentIds?: readonly string[];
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

  return {
    getConfig(): SystemConfigResult {
      return {
        rootTaskId: store.rootTaskId,
        configOptions: tasks?.configOptionsFor(tasks.defaultAgentId) ?? [],
        cancelTimeout,
        recentPathsLimit,
        agents: (agentIds ?? []).map((id) => ({ id })),
        defaultAgentId: tasks?.defaultAgentId ?? null,
      };
    },

    getVersion(): SystemVersionResult {
      return {
        server: serverVersion ?? "unknown",
        agent: tasks?.agentInfoFor(tasks.defaultAgentId) ?? null,
      };
    },

    recentPaths(limit: number): RecentPathView[] {
      const paths = store.listRecentPaths({
        limit: isNaN(limit) ? 0 : limit,
        ttlDays: recentPathsTtlDays,
      });
      return paths.map((entry) => ({
        ...entry,
        last_used_at: isoFromMillis(entry.last_used_at),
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
      if (parsed.taskId !== undefined && typeof parsed.taskId !== "string") {
        return { kind: "invalid_input", message: "Invalid taskId" };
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
      return (hostStatusLister?.list() ?? []).map((host) => ({
        name: host.name,
        url: host.url,
        state: host.state,
        ...(host.reason ? { reason: host.reason } : {}),
        since: isoFromMillis(host.since),
      }));
    },
  };
}
