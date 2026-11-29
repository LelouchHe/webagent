import type { LocalAgentDirectory } from "./agent-directory.ts";
import type {
  AttachmentMetaPort,
  LinkSyncOwnerPort,
  OpsPersistencePort,
  PushSubscriptionPort,
  ShareRouteHandler,
  VisibilityCoordinatorPort,
} from "./api/index.ts";
import type { InboxService } from "./api/index.ts";
import type { SystemService } from "./api/index.ts";
import type {
  TaskBashService,
  TaskCompactService,
  TaskMutationService,
  TaskPermissionService,
  TaskPromptService,
  TaskReadService,
} from "./api/index.ts";
import type { TaskListItem, TaskOps } from "./api/index.ts";
import type { ClientRegistry } from "./client-registry.ts";
import type { Config } from "./config.ts";
import { projectStoredEvents, toEventFeedEntries } from "./event-egress.ts";
import { createInboxService } from "./inbox-ops.ts";
import type { PushService } from "./push-service.ts";
import { handleShareRoutes } from "./share/routes.ts";
import type { SseManager } from "./sse-manager.ts";
import type { Store } from "./store/index.ts";
import { createSystemService } from "./system-ops.ts";
import { createTaskBashService, type TaskManager } from "./task/index.ts";
import { createTaskCompactService } from "./task-compact.ts";
import { createTaskMutationService } from "./task-mutations.ts";
import { createTaskPermissionService } from "./task-permissions.ts";
import { createTaskPromptService } from "./task-prompt.ts";
import { createTaskReadService } from "./task-reads.ts";
import type { AgentEvent } from "./types.ts";

export interface HostStatusRegistryLike {
  list(): Array<{
    name: string;
    url: string;
    state: string;
    reason?: string | null;
    since: number;
  }>;
  listRemoteChildrenOf(
    parentTaskIds: ReadonlySet<string>,
  ): Promise<Array<TaskListItem & { parentTaskId: string }>>;
}

export interface CoreServicesDeps {
  store: Store;
  tasks?: TaskManager;
  taskOps?: TaskOps;
  linkSyncOwner?: LinkSyncOwnerPort;
  sseManager: SseManager;
  clientRegistry?: ClientRegistry;
  publicDir: string;
  dataDir: string;
  agentIds?: string[];
  agentDirectory?: LocalAgentDirectory;
  limits: Pick<Config["limits"], "bash_output" | "image_upload"> &
    Partial<
      Pick<
        Config["limits"],
        "file_upload" | "cancel_timeout" | "recent_paths" | "recent_paths_ttl"
      >
    >;
  pushService?: PushService;
  serverVersion?: string;
  shareConfig?: Config["share"];
  hostRegistry?: HostStatusRegistryLike;
  attachmentSecret: Buffer;
}

export interface CoreServices {
  taskOps?: TaskOps;
  taskPrompt: TaskPromptService;
  taskBash: TaskBashService;
  taskCompact: TaskCompactService;
  taskPermissions: TaskPermissionService;
  taskMutations: TaskMutationService;
  taskReads: TaskReadService;
  inbox: InboxService;
  system: SystemService;
  ops: OpsPersistencePort;
  attachments: AttachmentMetaPort;
  push?: PushSubscriptionPort;
  visibility?: VisibilityCoordinatorPort;
  linkSyncOwner?: LinkSyncOwnerPort;
  shareHandler?: ShareRouteHandler;
}

const wiredCommittedEventManagers = new WeakSet<SseManager>();

export function createCoreServices(deps: CoreServicesDeps): CoreServices {
  const { store, tasks, sseManager, pushService, clientRegistry } = deps;

  if (!wiredCommittedEventManagers.has(sseManager)) {
    wiredCommittedEventManagers.add(sseManager);
    store.onEventsCommitted((rows) => {
      const projected = projectStoredEvents(rows, {
        store,
        tasks,
        attachmentSecret: deps.attachmentSecret,
      });
      for (const entry of toEventFeedEntries(projected)) {
        if (typeof sseManager.broadcastFeedEntry === "function") {
          sseManager.broadcastFeedEntry(entry);
        } else {
          sseManager.broadcast(entry as unknown as AgentEvent);
        }
      }
    });
  }

  const broadcast = (event: AgentEvent): void => {
    sseManager.broadcast(event);
  };

  const taskPrompt = createTaskPromptService({ store, tasks });
  const taskBash = createTaskBashService({
    store,
    tasks,
    bashOutputLimit: deps.limits.bash_output,
    broadcast,
  });
  const taskCompact = createTaskCompactService({ store, tasks, broadcast });
  const taskPermissions = createTaskPermissionService({
    store,
    tasks,
    pushService,
  });
  const taskMutations = createTaskMutationService({
    store,
    tasks,
    taskOps: deps.taskOps,
    agentIds: deps.agentIds,
    hasConfiguredHosts: deps.hostRegistry
      ? () => deps.hostRegistry!.list().length > 0
      : undefined,
    broadcast,
  });
  const taskReads = createTaskReadService({
    store,
    tasks,
    attachmentSecret: deps.attachmentSecret,
    hostChildrenReader: deps.hostRegistry,
  });
  const inbox = createInboxService({
    store,
    tasks,
    pushService,
    broadcast,
  });
  const system = createSystemService({
    store,
    tasks,
    agentIds: deps.agentIds,
    agentDirectory: deps.agentDirectory,
    serverVersion: deps.serverVersion,
    cancelTimeout: deps.limits.cancel_timeout ?? 0,
    recentPathsLimit: deps.limits.recent_paths ?? 10,
    recentPathsTtlDays: deps.limits.recent_paths_ttl ?? 30,
    hostStatusLister: deps.hostRegistry,
  });

  const attachments: AttachmentMetaPort = {
    hasTask: (taskId) => store.getTask(taskId) !== undefined,
    insertAttachment: (input) => {
      const row = store.insertAttachment(input);
      tasks?.invalidateLabelCache(input.taskId);
      return row;
    },
    getAttachmentByFile: (taskId, fileName) =>
      store.getAttachmentByFile(taskId, fileName),
  };

  const push: PushSubscriptionPort | undefined = pushService
    ? {
        getPublicKey: () => pushService.getPublicKey(),
        subscribe: ({ endpoint, auth, p256dh, clientId }) => {
          store.saveSubscription(endpoint, auth, p256dh);
          if (clientId) {
            pushService.registerClient(clientId, endpoint);
          }
        },
        registerClient: (clientId, endpoint) => {
          pushService.registerClient(clientId, endpoint);
        },
        unsubscribe: (endpoint) => {
          store.removeSubscription(endpoint);
        },
      }
    : undefined;

  const visibility: VisibilityCoordinatorPort | undefined = clientRegistry
    ? {
        reportVisibility: (clientId, taskIds, rev) => {
          if (!clientRegistry.get(clientId)) {
            clientRegistry.register(clientId, { capabilities: [] });
          }
          const { newlyVisibleTaskIds } = clientRegistry.setVisibility(
            clientId,
            taskIds,
            rev,
          );
          if (newlyVisibleTaskIds.length > 0 && pushService) {
            for (const taskId of newlyVisibleTaskIds) {
              void pushService.sendClose(`sess-${taskId}-done`);
              if (tasks) {
                for (const perm of tasks.pendingPermissions.values()) {
                  if (perm.taskId === taskId) {
                    void pushService.sendClose(
                      `sess-${taskId}-perm-${perm.requestId}`,
                    );
                  }
                }
              }
            }
          }
        },
      }
    : undefined;

  const shareConfig = deps.shareConfig;
  const shareHandler: ShareRouteHandler | undefined = shareConfig
    ? (req, res, readBody) =>
        handleShareRoutes(req, res, {
          store,
          tasks,
          config: shareConfig,
          dataDir: deps.dataDir,
          publicDir: deps.publicDir,
          readBody,
        })
    : undefined;

  return {
    taskOps: deps.tasks ? deps.taskOps : undefined,
    taskPrompt,
    taskBash,
    taskCompact,
    taskPermissions,
    taskMutations,
    taskReads,
    inbox,
    system,
    ops: store.ops,
    attachments,
    push,
    visibility,
    linkSyncOwner: deps.linkSyncOwner,
    shareHandler,
  };
}
