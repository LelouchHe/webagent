import type {
  TaskBashService,
  TaskCompactService,
  TaskListItem,
  TaskMutationService,
  TaskOps,
  TaskPermissionService,
  TaskPromptService,
  TaskReadService,
} from "../../api/index.ts";
import type { HostStatusReader, LocalAgentDirectory } from "../api.ts";
import type { Config } from "../../config.ts";
import type { PushService } from "../../push-service.ts";
import type { Store } from "../../store/index.ts";
import type { TaskManager } from "../../task/index.ts";
import type { AgentEvent } from "../../types.ts";
import { createTaskBashService } from "./task-bash.ts";
import { createTaskCompactService } from "./task-compact.ts";
import { createTaskMutationService } from "./task-mutations.ts";
import { createTaskPermissionService } from "./task-permissions.ts";
import { createTaskPromptService } from "./task-prompt.ts";
import { createTaskReadService } from "./task-reads.ts";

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
  limits: Pick<Config["limits"], "bash_output">;
  pushService?: PushService;
  hostRegistry?: LocalTaskServicesHostRegistry;
  attachmentSecret: Buffer;
  broadcast: (event: AgentEvent) => void;
}

export interface LocalTaskServices {
  taskPrompt: TaskPromptService;
  taskBash: TaskBashService;
  taskCompact: TaskCompactService;
  taskPermissions: TaskPermissionService;
  taskMutations: TaskMutationService;
  taskReads: TaskReadService;
}

export function createLocalTaskServices(
  deps: LocalTaskServicesDeps,
): LocalTaskServices {
  const { store, tasks, pushService, broadcast } = deps;
  return {
    taskPrompt: createTaskPromptService({ store, tasks }),
    taskBash: createTaskBashService({
      store,
      tasks,
      bashOutputLimit: deps.limits.bash_output,
      broadcast,
    }),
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
    taskReads: createTaskReadService({
      store,
      tasks,
      attachmentSecret: deps.attachmentSecret,
      hostChildrenReader: deps.hostRegistry,
    }),
  };
}
