import type {
  GetTaskDetailResult,
  GetTaskEventsInput,
  GetTaskEventsResult,
  GetTaskSnapshotResult,
  GetTaskStatusResult,
  TaskServiceCaller,
  RestTaskListInput,
  TaskReadService,
} from "./api/index.ts";
import type { TaskListItem } from "./api/index.ts";
import {
  projectImageReferences,
  projectStoredEvents,
  toEventFeedEntries,
} from "./event-egress.ts";
import { abbreviateHomePath } from "./home-path.ts";
import { isoFromMillis, isoFromMillisOrNull } from "./shared/time.ts";
import type { Store } from "./store/index.ts";
import type { TaskManager } from "./task/index.ts";

export interface HostChildrenReader {
  listRemoteChildrenOf(
    parentTaskIds: ReadonlySet<string>,
  ): Promise<Array<TaskListItem & { parentTaskId: string }>>;
}

export function buildActivationFields(
  store: Store,
  task: { id: string; cwd: string; parent_id: string | null } | undefined,
  options: {
    taskId: string;
    agentId?: string | null;
    parentId?: string | null;
  },
): {
  cwd: string | undefined;
  cwdDisplay: string | undefined;
  parentId: string | null;
  parentAgentId: string | null;
  agentId: string | null;
} {
  const parentId = task ? task.parent_id : (options.parentId ?? null);
  return {
    cwd: task?.cwd,
    cwdDisplay: task?.cwd ? abbreviateHomePath(task.cwd) : undefined,
    parentId,
    parentAgentId:
      task && parentId !== null
        ? (store.getBindingAgent(parentId) ?? null)
        : null,
    agentId:
      options.agentId !== undefined
        ? options.agentId
        : (store.getBindingAgent(options.taskId) ?? null),
  };
}

function canCallerReadTask(
  store: Store,
  taskId: string,
  caller: TaskServiceCaller | undefined,
): boolean {
  if (caller?.kind !== "host") return true;
  return store.getExternalParentLink(taskId)?.remote_host === caller.name;
}

export interface TaskReadServiceDeps {
  store: Store;
  tasks?: TaskManager;
  attachmentSecret: Buffer;
  hostChildrenReader?: HostChildrenReader;
}

export function createTaskReadService(
  deps: TaskReadServiceDeps,
): TaskReadService {
  const { store, tasks, attachmentSecret, hostChildrenReader } = deps;

  function fetchProjectedEvents(input: GetTaskEventsInput) {
    const isForwardCatchUp =
      input.afterSeq != null &&
      input.beforeSeq == null &&
      !input.excludeThinking &&
      input.text === undefined;
    const rawEvents = store.getEvents(input.taskId, {
      excludeThinking: input.excludeThinking,
      afterSeq: input.afterSeq,
      beforeSeq: input.beforeSeq,
      upToSeq: input.upToSeq,
      limit: input.limit,
      direction: isForwardCatchUp ? "asc" : "desc",
      text: input.text,
    });
    const projectedEvents = projectStoredEvents(rawEvents, {
      store,
      tasks,
      attachmentSecret,
    });
    const envelope: Record<string, unknown> = {
      events: toEventFeedEntries(projectedEvents),
    };
    if (!isForwardCatchUp) {
      envelope.imageReferences = projectImageReferences(
        store,
        input.taskId,
        attachmentSecret,
      );
    }
    if (input.limit != null && !isForwardCatchUp) {
      const total = store.getEventCount(input.taskId, {
        excludeThinking: input.excludeThinking,
      });
      const hasMore =
        rawEvents.length > 0
          ? store.getEvents(input.taskId, {
              excludeThinking: input.excludeThinking,
              beforeSeq: rawEvents[0].seq,
              limit: 1,
              text: input.text,
            }).length > 0
          : false;
      envelope.total = total;
      envelope.hasMore = hasMore;
    }
    return envelope;
  }

  return {
    async listRestTasks(input: RestTaskListInput): Promise<unknown[]> {
      const archivedIds = store.listArchivedTaskIds();
      const listedTasks = store.listTasks({
        ...(input.source ? { source: input.source } : {}),
        ...(input.agentId !== undefined ? { agentId: input.agentId } : {}),
        archived: input.archived,
      });
      const publicTasks = listedTasks.map((task) => {
        const {
          pending_compact_summary: _pendingCompactSummary,
          has_user_input: hasUserInput,
          remote_parent_id: _remoteParentId,
          ...publicTask
        } = task;
        return {
          ...publicTask,
          agentId: store.getBindingAgent(task.id) ?? null,
          created_at: isoFromMillis(task.created_at),
          last_active_at: isoFromMillis(task.last_active_at),
          deleted_at: isoFromMillisOrNull(task.deleted_at),
          cwdDisplay: abbreviateHomePath(task.cwd),
          hasUserInput: Boolean(hasUserInput),
          isRoot: store.isRootTaskId(task.id),
          archived: archivedIds.has(task.id),
        };
      });
      const externalParents = [
        ...new Set(
          listedTasks
            .filter((task) => task.remote_parent_id)
            .map((task) => task.remote_parent_id) as string[],
        ),
      ].map((id) => ({
        id,
        host: null,
        parent_id: null,
        title: null,
      }));
      const remoteTasks = (
        (await hostChildrenReader?.listRemoteChildrenOf(
          new Set(publicTasks.map((task) => task.id)),
        )) ?? []
      ).map((item) => ({
        id: item.id,
        host: item.host,
        parent_id: item.parentTaskId,
        title: item.title ?? null,
        ...(item.workflowStatus !== undefined
          ? { workflow_status: item.workflowStatus }
          : {}),
        ...(item.unreachable ? { unreachable: true } : {}),
      }));
      return [...publicTasks, ...remoteTasks, ...externalParents];
    },

    getStatus(input: {
      caller?: TaskServiceCaller;
      taskId: string;
    }): GetTaskStatusResult {
      const task = store.getTask(input.taskId);
      if (!task || !canCallerReadTask(store, input.taskId, input.caller)) {
        return { kind: "not_found" };
      }
      const busyKind = tasks?.getBusyKind(input.taskId) ?? null;
      const pendingPerms = tasks?.getPendingPermissions(input.taskId) ?? [];
      const lastEventAt = store
        .getLatestEventTimes([input.taskId])
        .get(input.taskId);
      return {
        kind: "ok",
        data: {
          busy: busyKind != null,
          busyKind,
          pendingPermissions: pendingPerms,
          title: task.title,
          workflowStatus: task.workflow_status,
          executionState: tasks?.getExecutionState(input.taskId) ?? "idle",
          lastEventAt: isoFromMillisOrNull(lastEventAt),
          lastAgentActivityAt:
            tasks?.getLastAgentActivityAt(input.taskId) ?? null,
        },
      };
    },

    getDetail(input: {
      caller?: TaskServiceCaller;
      taskId: string;
      warm: boolean;
    }): GetTaskDetailResult {
      const task = store.getTask(input.taskId);
      if (!task || !canCallerReadTask(store, input.taskId, input.caller)) {
        return { kind: "not_found" };
      }
      const wasLive = tasks?.liveTasks.has(input.taskId) ?? true;
      if (tasks && input.warm && !wasLive) {
        tasks.warmTaskInBackground(input.taskId);
      }
      const freshTask = store.getTask(input.taskId) ?? task;
      const configOptions = tasks
        ? tasks.applyStoredConfig(
            tasks.configOptionsForTask(freshTask.id),
            freshTask,
          )
        : [];
      return {
        kind: "ok",
        data: {
          id: freshTask.id,
          ...buildActivationFields(store, freshTask, { taskId: freshTask.id }),
          title: freshTask.title,
          source: freshTask.source,
          model: freshTask.model,
          mode: freshTask.mode,
          workflowStatus: freshTask.workflow_status,
          archived: store.isArchivedTask(freshTask.id),
          configOptions,
        },
      };
    },

    getSnapshot(input: {
      taskId: string;
      warm: boolean;
    }): GetTaskSnapshotResult {
      const task = store.getTask(input.taskId);
      if (!task) return { kind: "not_found" };
      if (!tasks) return { kind: "manager_unavailable" };
      if (input.warm && !tasks.liveTasks.has(input.taskId)) {
        tasks.warmTaskInBackground(input.taskId);
      }
      tasks.syncBusy(input.taskId);
      tasks.syncPendingPermissions(input.taskId);
      const runtimeState = tasks.state.getState(input.taskId);
      const lastEventSeq = store.getLastEventSeq(input.taskId);
      return {
        kind: "ok",
        data: {
          version: 1,
          seq: runtimeState.seq,
          task: {
            id: task.id,
            title: task.title,
            cwd: task.cwd,
            cwdDisplay: abbreviateHomePath(task.cwd),
            model: task.model,
            mode: task.mode,
            agentId: store.getBindingAgent(task.id) ?? null,
            createdAt: isoFromMillis(task.created_at),
            lastEventSeq,
          },
          runtime: runtimeState.runtime,
          streaming: tasks.getStreamingSnapshot(input.taskId),
          configOptions: tasks.applyStoredConfig(
            tasks.configOptionsForTask(input.taskId),
            task,
          ),
          imageReferences: projectImageReferences(
            store,
            input.taskId,
            attachmentSecret,
          ),
          agentCommands: tasks.getAgentCommands(input.taskId),
        },
      };
    },

    getEvents(input: GetTaskEventsInput): GetTaskEventsResult {
      const task = store.getTask(input.taskId);
      if (!task || !canCallerReadTask(store, input.taskId, input.caller)) {
        return { kind: "not_found" };
      }
      return {
        kind: "ok",
        data: fetchProjectedEvents(input),
      };
    },
  };
}
