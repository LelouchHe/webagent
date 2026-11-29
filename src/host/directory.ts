import {
  DirectoryHostNotConfiguredError,
  type AgentDetailResponse,
  type AgentDirectoryResponse,
  type AgentProbeResponse,
  type HostStatusEntry,
} from "../api/index.ts";
import { isoFromMillis } from "../shared/time.ts";
import type { DirectoryHost } from "./api.ts";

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
}

export function createDirectoryHost(deps: DirectoryHostDeps): DirectoryHost {
  const { local, remote } = deps;

  return {
    async listAgents(host?: string): Promise<AgentDirectoryResponse> {
      if (host === undefined) return local.list();
      if (!remote) throw new DirectoryHostNotConfiguredError(host);
      return remote.listAgents(host);
    },

    async getAgent(
      agentId: string,
      host?: string,
    ): Promise<AgentDetailResponse> {
      if (host === undefined) return local.get(agentId);
      if (!remote) throw new DirectoryHostNotConfiguredError(host);
      return remote.getAgent(host, agentId);
    },

    async probeAgent(
      agentId: string,
      host?: string,
    ): Promise<AgentProbeResponse> {
      if (host === undefined) return local.probe(agentId);
      if (!remote) throw new DirectoryHostNotConfiguredError(host);
      return remote.probeAgent(host, agentId);
    },

    listHosts(): HostStatusEntry[] {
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
