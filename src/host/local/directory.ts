import type { AgentEnvironment } from "../../agent-registry.ts";
import {
  DirectoryError,
  type AgentDetailResponse,
  type AgentDirectoryResponse,
  type AgentProbeResponse,
} from "../../api/index.ts";
import { raceWithSignal } from "../../bridge-probe.ts";
import { flattenConfigOptions } from "../../config-options.ts";
import type { AgentConfigOption } from "../../contracts/index.ts";
import type { ExecutionAdapter } from "../../execution-adapter.ts";
import { errorMessage, type ConfigOption } from "../../types.ts";
import type { LocalAgentDirectory } from "../api.ts";

/** Default owner-side deadline for one agent probe (spawn + session/new + retire). */
export const DEFAULT_AGENT_PROBE_TIMEOUT_MS = 30_000;

export interface LocalAgentDirectoryDeps {
  agentIds: readonly string[];
  agents?: AgentEnvironment;
  probeTimeoutMs?: number;
}

function projectAgentConfigOptions(
  configOptions: readonly ConfigOption[],
): AgentConfigOption[] {
  return flattenConfigOptions([...configOptions]).map((option) => {
    if (option.type === "boolean" || !("options" in option)) {
      return { type: "boolean", id: option.id, name: option.name };
    }
    return {
      type: "select",
      id: option.id,
      name: option.name,
      options: option.options.map((choice) => ({
        value: choice.value,
        name: choice.name,
        ...(choice.description !== undefined
          ? { description: choice.description }
          : {}),
      })),
    };
  });
}

function probeView(
  agentId: string,
  adapter: ExecutionAdapter,
  configOptions: readonly ConfigOption[],
): AgentProbeResponse {
  return {
    id: agentId,
    info: adapter.agentInfo,
    configOptions: projectAgentConfigOptions(configOptions),
  };
}

/**
 * Local agent directory shared by REST and the local Host path.
 *
 * Reads inspect only configured ids and existing adapters (never starting a
 * process). `probe` resolves on demand, runs one internal probe session via the
 * bridge, caches only while `null`, coalesces concurrent probes per agent, and
 * enforces a deadline without restarting the process.
 */
export function createLocalAgentDirectory(
  deps: LocalAgentDirectoryDeps,
): LocalAgentDirectory {
  const configuredIds = [...deps.agentIds];
  const configuredSet = new Set(configuredIds);
  const probeTimeoutMs = deps.probeTimeoutMs ?? DEFAULT_AGENT_PROBE_TIMEOUT_MS;
  const inFlightProbes = new Map<string, Promise<AgentProbeResponse>>();

  function assertConfigured(agentId: string): void {
    if (!configuredSet.has(agentId)) {
      throw new DirectoryError(
        "agent_not_found",
        `Agent ${agentId} is not configured`,
      );
    }
  }

  async function runProbe(agentId: string): Promise<AgentProbeResponse> {
    if (!deps.agents) {
      throw new DirectoryError(
        "agent_unavailable",
        `Agent ${agentId} failed to start: Agent runtime not available`,
      );
    }

    const controller = new AbortController();
    const timeoutError = new DirectoryError(
      "agent_probe_timeout",
      `Timed out probing agent ${agentId} after ${probeTimeoutMs}ms`,
    );
    const isAborted = (): boolean => controller.signal.aborted;
    const timer = setTimeout(() => {
      controller.abort(timeoutError);
    }, probeTimeoutMs);
    timer.unref();

    try {
      let adapter: ExecutionAdapter;
      try {
        adapter = await raceWithSignal(
          deps.agents.resolve(agentId),
          controller.signal,
        );
      } catch (err) {
        if (isAborted()) throw timeoutError;
        throw new DirectoryError(
          "agent_unavailable",
          `Agent ${agentId} failed to start: ${errorMessage(err)}`,
          { cause: err },
        );
      }

      if (isAborted()) throw timeoutError;
      if (adapter.cachedConfigOptions !== null) {
        return probeView(agentId, adapter, adapter.cachedConfigOptions);
      }

      let probedOptions;
      try {
        probedOptions = await adapter.probeConfigOptions({
          signal: controller.signal,
        });
      } catch (err) {
        if (isAborted()) throw timeoutError;
        throw new DirectoryError(
          "agent_probe_failed",
          `Failed to probe agent ${agentId}: ${errorMessage(err)}`,
          { cause: err },
        );
      }

      return probeView(
        agentId,
        adapter,
        adapter.setCachedConfigOptionsIfUnobserved(probedOptions),
      );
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
          };
        }),
      };
    },

    get(agentId: string): AgentDetailResponse {
      assertConfigured(agentId);
      const existing = deps.agents?.existing(agentId);
      return {
        id: agentId,
        info: existing?.agentInfo ?? null,
        configOptions:
          existing && existing.cachedConfigOptions !== null
            ? projectAgentConfigOptions(existing.cachedConfigOptions)
            : null,
      };
    },

    async probe(agentId: string): Promise<AgentProbeResponse> {
      assertConfigured(agentId);
      const existing = deps.agents?.existing(agentId);
      if (existing && existing.cachedConfigOptions !== null) {
        return probeView(agentId, existing, existing.cachedConfigOptions);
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
