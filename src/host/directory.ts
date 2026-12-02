import {
  DirectoryError,
  type AgentCaller,
  type AgentDetailResponse,
  type AgentDirectoryResponse,
  type AgentProbeResponse,
  type HostStatusEntry,
} from "../api/index.ts";
import {
  assertAgentCallerGeneration,
  type ExecutionAuthority,
} from "../execution-authority.ts";
import type {
  DirectoryHost,
  HostStatusReader,
  LocalAgentDirectory,
} from "./api.ts";

export interface RemoteDirectoryRegistry extends HostStatusReader {
  listAgents(host: string): Promise<AgentDirectoryResponse>;
  getAgent(host: string, agentId: string): Promise<AgentDetailResponse>;
  probeAgent(host: string, agentId: string): Promise<AgentProbeResponse>;
}

export interface DirectoryHostDeps {
  local: LocalAgentDirectory;
  remote?: RemoteDirectoryRegistry;
  authority: Pick<ExecutionAuthority, "accepts">;
}

function unconfiguredHost(host: string): never {
  throw new DirectoryError(
    "host_not_configured",
    `Host ${host} is not configured`,
  );
}

/**
 * Routed Host implementation for `DirectoryHost`: enforces caller generation
 * authority via `ExecutionAuthority` (same source as `LocalTaskHost`) and
 * dispatches local vs remote host directory operations.
 */
export function createDirectoryHost(deps: DirectoryHostDeps): DirectoryHost {
  const { local, remote, authority } = deps;
  const assertAgentCaller = (principal: AgentCaller): void => {
    assertAgentCallerGeneration(authority, principal);
  };

  return {
    async listAgents(
      principal: AgentCaller,
      host?: string,
    ): Promise<AgentDirectoryResponse> {
      assertAgentCaller(principal);
      if (host === undefined) return local.list();
      if (!remote) unconfiguredHost(host);
      return remote.listAgents(host);
    },

    async getAgent(
      principal: AgentCaller,
      agentId: string,
      host?: string,
    ): Promise<AgentDetailResponse> {
      assertAgentCaller(principal);
      if (host === undefined) return local.get(agentId);
      if (!remote) unconfiguredHost(host);
      return remote.getAgent(host, agentId);
    },

    async probeAgent(
      principal: AgentCaller,
      agentId: string,
      host?: string,
    ): Promise<AgentProbeResponse> {
      assertAgentCaller(principal);
      if (host === undefined) return local.probe(agentId);
      if (!remote) unconfiguredHost(host);
      return remote.probeAgent(host, agentId);
    },

    async listHosts(principal: AgentCaller): Promise<HostStatusEntry[]> {
      assertAgentCaller(principal);
      return remote?.listHostStatus() ?? [];
    },
  };
}
