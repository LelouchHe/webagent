import {
  DirectoryError,
  type AgentCaller,
  type AgentDetailResponse,
  type AgentDirectoryResponse,
  type AgentProbeResponse,
  type DirectoryOps,
  type HostStatusEntry,
} from "../api/index.ts";
import { isoFromMillis } from "../shared/time.ts";

export interface LocalDirectoryAdapter {
  list(): AgentDirectoryResponse;
  get(agentId: string): AgentDetailResponse;
  probe(agentId: string): Promise<AgentProbeResponse>;
}

export interface RemoteDirectoryRegistry {
  list(): Array<{
    name: string;
    url: string;
    state: string;
    reason?: string | null;
    since: number;
  }>;
  listAgents(host: string): Promise<AgentDirectoryResponse>;
  getAgent(host: string, agentId: string): Promise<AgentDetailResponse>;
  probeAgent(host: string, agentId: string): Promise<AgentProbeResponse>;
}

export interface DirectoryHostDeps {
  local: LocalDirectoryAdapter;
  remote?: RemoteDirectoryRegistry;
  authorizeCaller: (caller: AgentCaller) => void;
}

function unconfiguredHost(host: string): never {
  throw new DirectoryError(
    "host_not_configured",
    `Host ${host} is not configured`,
    { host },
  );
}

/**
 * Directory entrypoint for MCP: enforces caller generation authority and
 * dispatches local vs remote host directory operations in one layer.
 */
export function createDirectoryHost(deps: DirectoryHostDeps): DirectoryOps {
  const { local, remote, authorizeCaller } = deps;

  return {
    async listAgents(
      caller: AgentCaller,
      host?: string,
    ): Promise<AgentDirectoryResponse> {
      authorizeCaller(caller);
      if (host === undefined) return local.list();
      if (!remote) unconfiguredHost(host);
      return remote.listAgents(host);
    },

    async getAgent(
      caller: AgentCaller,
      agentId: string,
      host?: string,
    ): Promise<AgentDetailResponse> {
      authorizeCaller(caller);
      if (host === undefined) return local.get(agentId);
      if (!remote) unconfiguredHost(host);
      return remote.getAgent(host, agentId);
    },

    async probeAgent(
      caller: AgentCaller,
      agentId: string,
      host?: string,
    ): Promise<AgentProbeResponse> {
      authorizeCaller(caller);
      if (host === undefined) return local.probe(agentId);
      if (!remote) unconfiguredHost(host);
      return remote.probeAgent(host, agentId);
    },

    async listHosts(caller: AgentCaller): Promise<HostStatusEntry[]> {
      authorizeCaller(caller);
      return (remote?.list() ?? []).map((host) => ({
        name: host.name,
        url: host.url,
        state: host.state,
        ...(host.reason ? { reason: host.reason } : {}),
        since: isoFromMillis(host.since),
      }));
    },
  };
}
