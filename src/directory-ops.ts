import type {
  AgentCaller,
  AgentDetailResponse,
  AgentDirectoryResponse,
  AgentProbeResponse,
  DirectoryOps,
  HostStatusEntry,
} from "./api/index.ts";
import type { DirectoryHost } from "./host/api.ts";
import type { TaskManager } from "./task/index.ts";

export function createDirectoryOpsCore(deps: {
  host: DirectoryHost;
  tasks: Pick<TaskManager, "authority">;
}): DirectoryOps {
  const { host, tasks } = deps;

  function authorizeAgent(principal: AgentCaller): void {
    if (principal.generation === null) {
      throw new Error("execution_replaced");
    }
    if (
      !tasks.authority.accepts({
        taskId: principal.taskId,
        generation: principal.generation,
      })
    ) {
      throw new Error("execution_replaced");
    }
  }

  return {
    async listAgents(
      caller: AgentCaller,
      hostName?: string,
    ): Promise<AgentDirectoryResponse> {
      authorizeAgent(caller);
      return host.listAgents(hostName);
    },

    async getAgent(
      caller: AgentCaller,
      agentId: string,
      hostName?: string,
    ): Promise<AgentDetailResponse> {
      authorizeAgent(caller);
      return host.getAgent(agentId, hostName);
    },

    async probeAgent(
      caller: AgentCaller,
      agentId: string,
      hostName?: string,
    ): Promise<AgentProbeResponse> {
      authorizeAgent(caller);
      return host.probeAgent(agentId, hostName);
    },

    async listHosts(caller: AgentCaller): Promise<HostStatusEntry[]> {
      authorizeAgent(caller);
      return host.listHosts();
    },
  };
}
