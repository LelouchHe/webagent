import type {
  TaskListItem,
  TaskMutationService,
  TaskOps,
} from "../../api/index.ts";
import type { HostStatusReader, LocalAgentDirectory } from "../api.ts";
import type { Store } from "../../store/index.ts";
import type { TaskManager } from "../../task/index.ts";
import type { AgentEvent } from "../../types.ts";
import { createTaskMutationService } from "./task-mutations.ts";

export interface LocalTaskServicesHostRegistry extends HostStatusReader {
  listRemoteChildrenOf(
    parentTaskIds: ReadonlySet<string>,
  ): Promise<Array<TaskListItem & { parentTaskId: string }>>;
}

export interface LocalTaskServicesDeps {
  store: Store;
  tasks?: TaskManager;
  taskOps?: TaskOps;
  agentDirectory: LocalAgentDirectory;
  hostRegistry?: LocalTaskServicesHostRegistry;
  broadcast: (event: AgentEvent) => void;
}

export interface LocalTaskServices {
  taskMutations: TaskMutationService;
}

export function createLocalTaskServices(
  deps: LocalTaskServicesDeps,
): LocalTaskServices {
  const { store, tasks, broadcast } = deps;
  return {
    taskMutations: createTaskMutationService({
      store,
      tasks,
      taskOps: deps.taskOps,
      agentIds: deps.agentDirectory.list().agents.map((entry) => entry.id),
      hasConfiguredHosts: deps.hostRegistry
        ? () => deps.hostRegistry!.listHostStatus().length > 0
        : undefined,
      broadcast,
    }),
  };
}
