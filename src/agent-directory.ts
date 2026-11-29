import type { AgentEnvironment } from "./agent-registry.ts";
import {
  AgentNotFoundError,
  AgentProbeFailedError,
  AgentProbeTimeoutError,
  AgentStartFailedError,
  type AgentDetailResponse,
  type AgentDirectoryResponse,
  type AgentProbeResponse,
} from "./api/index.ts";
import type { ExecutionAdapter } from "./execution-adapter.ts";
import { errorMessage } from "./types.ts";

/** Default owner-side deadline for one agent probe (spawn + session/new + retire). */
export const DEFAULT_AGENT_PROBE_TIMEOUT_MS = 30_000;

export interface LocalAgentDirectory {
  list(): AgentDirectoryResponse;
  get(agentId: string): AgentDetailResponse;
  probe(agentId: string): Promise<AgentProbeResponse>;
}

export interface LocalAgentDirectoryDeps {
  agentIds: readonly string[];
  agents?: AgentEnvironment;
  probeTimeoutMs?: number;
}

function raceResolveWithAbort(
  promise: Promise<ExecutionAdapter>,
  signal: AbortSignal,
): Promise<ExecutionAdapter> {
  return new Promise<ExecutionAdapter>((resolve, reject) => {
    const onAbort = () => {
      // Suppress unhandled rejection if `resolve` fails after we timed out.
      promise.catch(() => {});
      reject(
        signal.reason instanceof Error
          ? signal.reason
          : new Error("Probe timed out"),
      );
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (adapter) => {
        signal.removeEventListener("abort", onAbort);
        resolve(adapter);
      },
      (err: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(err instanceof Error ? err : new Error(String(err)));
      },
    );
  });
}

/**
 * Local agent directory shared by REST and the local Host path.
 *
 * Reads (`list`, `get`) inspect only configured ids and already-created
 * adapters — never starting an agent process. `probe` starts the agent on
 * demand if needed, opens one internal probe session via the bridge, caches
 * the result only if the process cache is still `null`, coalesces concurrent
 * probes per agent, and enforces a deadline without restarting the process.
 */
export function createLocalAgentDirectory(
  deps: LocalAgentDirectoryDeps,
): LocalAgentDirectory {
  const configuredIds = [...deps.agentIds];
  const configuredSet = new Set(configuredIds);
  const probeTimeoutMs = deps.probeTimeoutMs ?? DEFAULT_AGENT_PROBE_TIMEOUT_MS;
  const inFlightProbes = new Map<string, Promise<AgentProbeResponse>>();

  function isConfigured(agentId: string): boolean {
    return configuredSet.has(agentId);
  }

  function snapshot(agentId: string): AgentDetailResponse {
    const existing = deps.agents?.existing(agentId);
    return {
      id: agentId,
      info: existing?.agentInfo ?? null,
      live: existing ? existing.isAvailable() : false,
      configOptions: existing ? existing.cachedConfigOptions : null,
    };
  }

  async function runProbe(agentId: string): Promise<AgentProbeResponse> {
    if (!deps.agents) {
      throw new AgentStartFailedError(agentId, "Agent runtime not available");
    }

    const controller = new AbortController();
    const timeoutError = new AgentProbeTimeoutError(agentId, probeTimeoutMs);
    const isAborted = (): boolean => controller.signal.aborted;
    const timer = setTimeout(() => {
      controller.abort(timeoutError);
    }, probeTimeoutMs);
    timer.unref();

    try {
      let adapter: ExecutionAdapter;
      try {
        adapter = await raceResolveWithAbort(
          deps.agents.resolve(agentId),
          controller.signal,
        );
      } catch (err) {
        if (isAborted()) throw timeoutError;
        throw new AgentStartFailedError(agentId, errorMessage(err), {
          cause: err,
        });
      }

      if (isAborted()) throw timeoutError;

      // A real session may have populated the cache while we waited for resolve.
      if (adapter.cachedConfigOptions !== null) {
        return {
          id: agentId,
          info: adapter.agentInfo,
          live: adapter.isAvailable(),
          configOptions: adapter.cachedConfigOptions,
        };
      }

      let probedOptions;
      try {
        probedOptions = await adapter.probeConfigOptions({
          signal: controller.signal,
        });
      } catch (err) {
        if (isAborted()) throw timeoutError;
        throw new AgentProbeFailedError(agentId, errorMessage(err), {
          cause: err,
        });
      }

      // Only write if still unobserved; never overwrite a real session's update.
      const configOptions =
        adapter.setCachedConfigOptionsIfUnobserved(probedOptions);

      return {
        id: agentId,
        info: adapter.agentInfo,
        live: adapter.isAvailable(),
        configOptions,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    list(): AgentDirectoryResponse {
      return {
        defaultAgentId: deps.agents?.defaultAgentId ?? null,
        agents: configuredIds.map((id) => {
          const existing = deps.agents?.existing(id);
          return {
            id,
            info: existing?.agentInfo ?? null,
            live: existing ? existing.isAvailable() : false,
          };
        }),
      };
    },

    get(agentId: string): AgentDetailResponse {
      if (!isConfigured(agentId)) {
        throw new AgentNotFoundError(agentId);
      }
      return snapshot(agentId);
    },

    async probe(agentId: string): Promise<AgentProbeResponse> {
      if (!isConfigured(agentId)) {
        throw new AgentNotFoundError(agentId);
      }

      const existing = deps.agents?.existing(agentId);
      if (existing && existing.cachedConfigOptions !== null) {
        return {
          id: agentId,
          info: existing.agentInfo,
          live: existing.isAvailable(),
          configOptions: existing.cachedConfigOptions,
        };
      }

      const active = inFlightProbes.get(agentId);
      if (active) return active;

      const flight = runProbe(agentId).finally(() => {
        if (inFlightProbes.get(agentId) === flight) {
          inFlightProbes.delete(agentId);
        }
      });
      inFlightProbes.set(agentId, flight);
      return flight;
    },
  };
}
