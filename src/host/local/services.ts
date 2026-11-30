import type {
  TaskCompactService,
  TaskListItem,
  TaskMutationService,
  TaskOps,
  TaskPermissionService,
  TaskPromptService,
} from "../../api/index.ts";
import type { HostStatusReader, LocalAgentDirectory } from "../api.ts";
import type { PushService } from "../../push-service.ts";
import type { Store } from "../../store/index.ts";
import type { TaskManager } from "../../task/index.ts";
import type { AgentEvent } from "../../types.ts";
import { createTaskCompactService } from "./task-compact.ts";
import { createTaskMutationService } from "./task-mutations.ts";
import { createTaskPermissionService } from "./task-permissions.ts";
import { createTaskPromptService } from "./task-prompt.ts";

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
  pushService?: PushService;
  hostRegistry?: LocalTaskServicesHostRegistry;
  broadcast: (event: AgentEvent) => void;
}

export interface LocalTaskServices {
  taskPrompt: TaskPromptService;
  taskCompact: TaskCompactService;
  taskPermissions: TaskPermissionService;
  taskMutations: TaskMutationService;
}

export function createLocalTaskServices(
  deps: LocalTaskServicesDeps,
): LocalTaskServices {
  const { store, tasks, pushService, broadcast } = deps;
  return {
    taskPrompt: createTaskPromptService({ store, tasks }),
    taskCompact: createTaskCompactService({ store, tasks, broadcast }),
    taskPermissions: createTaskPermissionService({
      store,
      tasks,
      pushService,
    }),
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
