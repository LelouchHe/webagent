import type {
  GetTaskDetailResult,
  GetTaskEventsInput,
  GetTaskEventsResult,
  GetTaskSnapshotResult,
  GetTaskStatusResult,
  RestTaskListInput,
  TaskListEntry,
  UserCaller,
} from "../../api/index.ts";
import {
  projectImageReferences,
  projectStoredEvents,
  toEventFeedEntries,
} from "../../event-egress.ts";
import { abbreviateHomePath } from "../../home-path.ts";
import { isoFromMillis, isoFromMillisOrNull } from "../../shared/time.ts";
import type { Store } from "../../store/index.ts";
import type { TaskManager } from "../../task/index.ts";
import type {
  ExternalParentTaskSummary,
  RemoteChildTaskSummary,
  TaskDetailChild,
  TaskSummary,
} from "../../types.ts";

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

export interface LocalTaskReadsDeps {
  store: Store;
  tasks?: TaskManager;
  attachmentSecret: Buffer;
}

export function createLocalTaskReads(deps: LocalTaskReadsDeps) {
  const { store, tasks, attachmentSecret } = deps;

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
    const envelope: import("../../contracts/index.ts").TaskEventsResponse = {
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
    listRestTasks(input: RestTaskListInput): TaskListEntry[] {
      const archivedIds = store.listArchivedTaskIds();
      const listedTasks = store.listTasks({
        ...(input.source ? { source: input.source } : {}),
        ...(input.agentId !== undefined ? { agentId: input.agentId } : {}),
        archived: input.archived,
      });
      const publicTasks: TaskSummary[] = listedTasks.map((task) => ({
        id: task.id,
        cwd: task.cwd,
        cwdDisplay: abbreviateHomePath(task.cwd),
        title: task.title,
        model: task.model,
        mode: task.mode,
        reasoningEffort: task.reasoning_effort,
        source: task.source,
        createdAt: isoFromMillis(task.created_at),
        lastActiveAt: isoFromMillis(task.last_active_at),
        deletedAt: isoFromMillisOrNull(task.deleted_at),
        parentId: task.parent_id,
        workflowStatus: task.workflow_status,
        hasUserInput: Boolean(task.has_user_input),
        agentId: store.getBindingAgent(task.id) ?? null,
        isRoot: store.isRootTaskId(task.id),
        archived: archivedIds.has(task.id),
      }));
      const parentIds = new Set(publicTasks.map((task) => task.id));
      const remoteTasks: RemoteChildTaskSummary[] = store
        .listRemoteChildren()
        .filter((link) => parentIds.has(link.local_task_id))
        .map((link) => {
          const creation = store.getRemoteChildCreationInfo(
            link.local_task_id,
            link.remote_task_id,
          );
          return {
            id: link.remote_task_id,
            host: link.remote_host,
            parentId: link.local_task_id,
            title: store.getRemoteChildTitle(
              link.local_task_id,
              link.remote_task_id,
            ),
            agentId: creation.agentId,
            cwd: creation.cwd,
          };
        });
      const externalParents: ExternalParentTaskSummary[] = [
        ...new Set(
          listedTasks
            .filter((task) => task.remote_parent_id)
            .map((task) => task.remote_parent_id) as string[],
        ),
      ].map((id) => ({
        id,
        host: null,
        parentId: null,
        title: null,
      }));
      return [...publicTasks, ...remoteTasks, ...externalParents];
    },

    getStatus(
      _caller: UserCaller,
      input: { taskId: string },
    ): GetTaskStatusResult {
      const task = store.getTask(input.taskId);
      if (!task) {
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

    getDetail(
      _caller: UserCaller,
      input: { taskId: string; warm: boolean },
    ): GetTaskDetailResult {
      const task = store.getTask(input.taskId);
      if (!task) {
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
      const localChildren: TaskDetailChild[] = [];
      for (const childId of store.listChildren(freshTask.id)) {
        const child = store.getTask(childId);
        if (!child) continue;
        localChildren.push({
          id: child.id,
          title: child.title,
          workflowStatus: child.workflow_status,
        });
      }
      const remoteChildren: TaskDetailChild[] = store
        .listRemoteChildren()
        .filter((link) => link.local_task_id === freshTask.id)
        .map((link) => ({
          id: link.remote_task_id,
          title: store.getRemoteChildTitle(
            link.local_task_id,
            link.remote_task_id,
          ),
          host: link.remote_host,
        }));
      const { parentAgentId, ...activation } = buildActivationFields(
        store,
        freshTask,
        { taskId: freshTask.id },
      );
      const hasExternalParent =
        freshTask.parent_id === null && freshTask.remote_parent_id !== null;
      return {
        kind: "ok",
        data: {
          id: freshTask.id,
          ...activation,
          parentId: freshTask.parent_id ?? freshTask.remote_parent_id ?? null,
          ...(hasExternalParent ? {} : { parentAgentId }),
          title: freshTask.title,
          source: freshTask.source,
          model: freshTask.model,
          mode: freshTask.mode,
          workflowStatus: freshTask.workflow_status,
          archived: store.isArchivedTask(freshTask.id),
          configOptions,
          children: [...localChildren, ...remoteChildren],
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

    getEvents(
      _caller: UserCaller,
      input: GetTaskEventsInput,
    ): GetTaskEventsResult {
      const task = store.getTask(input.taskId);
      if (!task) {
        return { kind: "not_found" };
      }
      return {
        kind: "ok",
        data: fetchProjectedEvents(input),
      };
    },
  };
}
