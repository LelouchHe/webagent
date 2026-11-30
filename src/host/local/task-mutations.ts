import { AgentUnavailableError } from "../../agent-registry.ts";
import type {
  ArchiveResult,
  BootstrapResult,
  BootstrapTaskResult,
  ClearBodyReadResult,
  ClearResult,
  DeleteTaskResult,
  CancelTaskCommand,
  CancelTaskResult,
  TaskServiceCaller,
  RestTaskCreateInput,
  RestTaskCreateResult,
  SendCollaborationMessageOptions,
  SendCollaborationMessageResult,
  SetConfigBodyReadResult,
  SetConfigResult,
  SetTitleBodyReadResult,
  SetTitleResult,
  TaskMutationService,
  UnarchiveResult,
} from "../../api/index.ts";
import {
  TaskRemoteCancelError,
  type TaskCancelCommand,
  type TaskOps,
} from "../../api/index.ts";
import {
  COLLABORATION_MESSAGE_NAMESPACE,
  opIdentity,
} from "../../op-identity.ts";
import { validateTaskTitle } from "../../shared/task-title.ts";
import { isEmptyExecutionSlot, type Store } from "../../store/index.ts";
import {
  AgentNotReadyError,
  TaskBusyError,
  TaskNotFoundError,
  type TaskManager,
} from "../../task/index.ts";
import {
  TaskDeleteStateChangedError,
  TaskRemoteDeleteError,
} from "../../task-delete.ts";
import { buildActivationFields } from "./task-reads.ts";
import { errorMessage, type AgentEvent } from "../../types.ts";

export interface TaskMutationServiceDeps {
  store: Store;
  tasks?: TaskManager;
  taskOps?: TaskOps;
  agentIds?: readonly string[];
  hasConfiguredHosts?: () => boolean;
  broadcast: (event: AgentEvent) => void;
}

function classifyDeleteError(
  store: Store,
  taskId: string,
  err: unknown,
  isHostScope: boolean,
): DeleteTaskResult {
  const message =
    err instanceof TaskBusyError
      ? `Cancel active work in ${store.getTaskPath(err.taskId) ?? err.taskId} before deleting this task`
      : err instanceof Error
        ? err.message
        : String(err);

  if (err instanceof TaskNotFoundError) {
    return { kind: "not_found", taskId };
  }
  if (err instanceof TaskBusyError) {
    return { kind: "busy", failedTaskId: err.taskId, message };
  }
  if (err instanceof TaskRemoteDeleteError) {
    return {
      kind: "remote_delete_failed",
      outcome: err.outcome,
      code: err.code,
      host: err.host,
      failedTaskId: err.failedTaskId,
      remoteStatus: err.remoteStatus,
      deletedRemoteTasks: err.deletedRemoteTasks,
      message,
    };
  }
  if (err instanceof TaskDeleteStateChangedError) {
    return {
      kind: "state_changed",
      code: err.code,
      failedTaskId: err.failedTaskId,
      deletedRemoteTasks: err.deletedRemoteTasks,
      message,
    };
  }
  if (isHostScope) {
    throw err;
  }
  if (err instanceof AgentUnavailableError) {
    return { kind: "agent_unavailable", message };
  }
  return { kind: "invalid", message };
}

export function createTaskMutationService(
  deps: TaskMutationServiceDeps,
): TaskMutationService {
  const { store, tasks, taskOps, hasConfiguredHosts, broadcast } = deps;
  const agentDirectory = (): Array<{ id: string }> =>
    (deps.agentIds ?? []).map((id) => ({ id }));

  // Single-flight bootstrap promise scoped to this service / handler instance.
  let bootstrapTaskPromise: Promise<
    Omit<BootstrapTaskResult, "agents" | "defaultAgentId">
  > | null = null;

  async function handleExitRootDelete(
    taskId: string,
    clientOpId: string | null,
  ): Promise<DeleteTaskResult> {
    if (!tasks) return { kind: "manager_unavailable" };
    try {
      const result = await tasks.exitRoot();
      const replacedBy = result.rootTaskId;
      for (const entry of result.affected) {
        broadcast({
          type: "task_deleted",
          taskId: entry.id,
          agentId: entry.agentId,
          ...(entry.id === taskId ? { parentId: null, replacedBy } : {}),
          ...(entry.id === taskId && clientOpId ? { clientOpId } : {}),
        });
      }
      const root = store.getTask(replacedBy);
      if (root) {
        broadcast({
          type: "task_created",
          taskId: root.id,
          ...buildActivationFields(store, root, { taskId: root.id }),
          title: root.title,
          configOptions: tasks.applyStoredConfig(
            tasks.configOptionsForTask(root.id),
            root,
          ),
          agentCommands: tasks.getAgentCommands(root.id),
        });
      }
      return { kind: "root_replaced", taskId, replacedBy };
    } catch (err) {
      return classifyDeleteError(store, taskId, err, false);
    }
  }

  return {
    async createFromRest(
      caller: TaskServiceCaller,
      input: RestTaskCreateInput,
    ): Promise<RestTaskCreateResult> {
      if (!tasks || !taskOps) return { kind: "manager_unavailable" };
      const source = input.source ?? "auto";
      const title =
        input.title !== undefined ? validateTaskTitle(input.title) : undefined;
      if (
        title !== undefined &&
        (title === null || (!input.parentId && caller.kind !== "host"))
      ) {
        return {
          kind: "invalid_input",
          message: "a named child needs a non-empty title and a parent",
        };
      }
      const created = await taskOps.create(caller, {
        cwd: input.cwd,
        inheritFromTaskId: input.inheritFromTaskId,
        source,
        parentId: input.parentId,
        title: title ?? undefined,
        workflowStatus: title ? "idle" : undefined,
        agentId: input.agentId,
        host: input.host,
        opId: input.opId,
      });
      return { kind: "created", result: created };
    },

    async setConfig(
      taskId: string,
      configId: string,
      readInput: () => Promise<SetConfigBodyReadResult>,
    ): Promise<SetConfigResult> {
      const task = store.getTask(taskId);
      if (!task) return { kind: "not_found" };
      if (!tasks) return { kind: "manager_unavailable" };

      let execution;
      try {
        execution = await tasks.resolveTaskExecution(taskId);
      } catch (err) {
        return {
          kind: "agent_unavailable",
          message:
            err instanceof AgentUnavailableError
              ? "Agent is not available for this task"
              : errorMessage(err),
        };
      }
      const capturedLease = tasks.authority.leaseFor(taskId);

      const parsed = await readInput();
      if (parsed.kind === "invalid_json") {
        return { kind: "invalid_input", message: "Invalid JSON" };
      }
      if (parsed.kind === "invalid_input") {
        return { kind: "invalid_input", message: parsed.message };
      }
      if (parsed.value === undefined) {
        return {
          kind: "invalid_input",
          message: "Missing required field: value",
        };
      }

      if (
        !tasks.authority.accepts(capturedLease) ||
        store.getBindingAgent(taskId) !== execution.agentId
      ) {
        return { kind: "execution_replaced" };
      }

      try {
        await tasks.ensureResumed(execution.bridge, taskId);
      } catch (err) {
        return {
          kind: "resume_failed",
          message: `Failed to resume task: ${errorMessage(err)}`,
        };
      }

      if (
        !tasks.authority.accepts(capturedLease) ||
        store.getBindingAgent(taskId) !== execution.agentId
      ) {
        return { kind: "execution_replaced" };
      }

      try {
        const configOptions = await execution.bridge.setConfigOption(
          taskId,
          configId,
          parsed.value,
        );
        for (const opt of configOptions) {
          if (typeof opt.currentValue === "string") {
            store.updateTaskConfig(taskId, opt.id, opt.currentValue);
          }
        }
        broadcast({
          type: "config_option_update",
          taskId,
          configOptions,
        });
        const resolvedOption = configOptions.find(
          (option) => option.id === configId,
        );
        if (resolvedOption) {
          broadcast({
            type: "config_set",
            taskId,
            configId,
            value: resolvedOption.currentValue,
          } as AgentEvent);
        }
        return { kind: "ok", configOptions };
      } catch (err) {
        return {
          kind: "failed",
          message: `Failed to set ${configId}: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    },

    async setTitle(
      taskId: string,
      readInput: () => Promise<SetTitleBodyReadResult>,
    ): Promise<SetTitleResult> {
      const task = store.getTask(taskId);
      if (!task) return { kind: "not_found" };

      const parsed = await readInput();
      if (parsed.kind === "invalid_json") {
        return { kind: "invalid_input", message: "Invalid JSON" };
      }
      if (parsed.kind === "invalid_input") {
        return { kind: "invalid_input", message: parsed.message };
      }
      if (!parsed.value) {
        return {
          kind: "invalid_input",
          message: "Missing required field: value",
        };
      }
      const title = validateTaskTitle(parsed.value);
      if (title === null) {
        return {
          kind: "invalid_input",
          message:
            "Title must be non-empty and must not be '.', '..', or contain '/'",
        };
      }
      if (
        task.parent_id !== null &&
        store
          .listTasks()
          .concat(store.listTasks({ archived: true }))
          .some(
            (live) =>
              live.parent_id === task.parent_id &&
              live.id !== task.id &&
              live.title === title,
          )
      ) {
        return {
          kind: "invalid_input",
          message: "A sibling task already has that title",
        };
      }
      try {
        store.updateTaskTitle(taskId, title);
      } catch (err) {
        if (/UNIQUE constraint failed/i.test(String(err))) {
          return {
            kind: "invalid_input",
            message: "A sibling task already has that title",
          };
        }
        throw err;
      }
      broadcast({
        type: "task_title_updated",
        taskId,
        title,
      });
      return { kind: "ok", title };
    },

    async bootstrap(): Promise<BootstrapResult> {
      if (!tasks) return { kind: "manager_unavailable" };
      const taskManager = tasks;

      bootstrapTaskPromise ??= (async () => {
        const existing = store
          .listTasks({
            agentId: taskManager.defaultAgentId,
          })
          .at(0);
        if (existing) {
          return {
            id: existing.id,
            ...buildActivationFields(store, existing, { taskId: existing.id }),
            title: existing.title,
            source: existing.source,
            configOptions: [],
            agentCommands: taskManager.getAgentCommands(existing.id),
            created: false,
          };
        }

        const rootBinding = store.getCurrentExecutionBinding(store.rootTaskId);
        const rootMaterialized =
          rootBinding !== undefined &&
          !isEmptyExecutionSlot(store.rootTaskId, rootBinding.agent_session_id);
        if (rootMaterialized) {
          const root = store.getTask(store.rootTaskId);
          if (root) {
            return {
              id: root.id,
              ...buildActivationFields(store, root, {
                taskId: root.id,
                agentId: rootBinding.agent_key,
              }),
              title: root.title,
              source: root.source,
              configOptions: [],
              agentCommands: taskManager.getAgentCommands(root.id),
              created: false,
            };
          }
        }

        const root = await taskManager.ensureRootLive();
        const result = {
          id: root.id,
          ...buildActivationFields(store, root, { taskId: root.id }),
          title: root.title,
          source: root.source,
          configOptions: taskManager.applyStoredConfig(
            taskManager.configOptionsForTask(root.id),
            root,
          ),
          agentCommands: taskManager.getAgentCommands(root.id),
          created: true,
        };
        broadcast({
          type: "task_created",
          taskId: root.id,
          cwd: result.cwd,
          cwdDisplay: result.cwdDisplay,
          title: result.title,
          parentId: result.parentId,
          parentAgentId: result.parentAgentId,
          agentId: result.agentId,
          configOptions: result.configOptions,
          agentCommands: result.agentCommands,
        });
        return result;
      })().finally(() => {
        bootstrapTaskPromise = null;
      });

      try {
        const result = await bootstrapTaskPromise;
        return {
          kind: "ok",
          data: {
            ...result,
            agents: agentDirectory(),
            defaultAgentId: taskManager.defaultAgentId,
          },
        };
      } catch (err) {
        return {
          kind: "failed",
          message: err instanceof Error ? err.message : String(err),
        };
      }
    },

    async clear(
      taskId: string,
      readInput: () => Promise<ClearBodyReadResult>,
    ): Promise<ClearResult> {
      const task = store.getTask(taskId);
      if (!task) return { kind: "not_found" };
      if (!tasks) return { kind: "manager_unavailable" };
      if (tasks.getGateBusyKind(taskId) !== null) {
        return {
          kind: "busy",
          message: "Cancel active work before clearing the task",
        };
      }

      const parsed = await readInput();
      if (parsed.kind === "invalid_json") {
        return { kind: "invalid_input", message: "Invalid JSON" };
      }
      if (parsed.kind === "invalid_input") {
        return { kind: "invalid_input", message: parsed.message };
      }

      const boundAgent = store.getBindingAgent(taskId);
      const targetAgentId =
        parsed.agentId ??
        (boundAgent && tasks.isAgentConfigured(boundAgent)
          ? boundAgent
          : tasks.defaultAgentId);
      if (!tasks.isAgentConfigured(targetAgentId)) {
        return {
          kind: "invalid_input",
          message: `Agent ${targetAgentId} is not configured`,
        };
      }

      let bridge;
      try {
        bridge = await tasks.resolveAgentTransport(targetAgentId);
      } catch (err) {
        return {
          kind: "agent_unavailable",
          message: `Agent ${targetAgentId} is not available: ${errorMessage(err)}`,
          agentId: targetAgentId,
        };
      }

      try {
        const result = await tasks.clearTask(bridge, taskId, parsed.cwd, {
          reason: "explicit_clear",
        });
        const fresh = store.getTask(taskId)!;
        broadcast({
          type: "task_created",
          taskId,
          ...buildActivationFields(store, fresh, { taskId }),
          title: fresh.title,
          configOptions: result.configOptions,
          agentCommands: tasks.getAgentCommands(taskId),
        } satisfies AgentEvent);
        return {
          kind: "ok",
          data: {
            id: taskId,
            ...buildActivationFields(store, fresh, { taskId }),
            title: fresh.title,
            source: fresh.source,
            configOptions: result.configOptions,
            agentCommands: tasks.getAgentCommands(taskId),
          },
        };
      } catch (err) {
        if (err instanceof TaskBusyError) {
          return { kind: "busy", message: err.message };
        }
        if (err instanceof TaskNotFoundError) {
          return { kind: "not_found", message: err.message };
        }
        return {
          kind: "invalid_input",
          message: err instanceof Error ? err.message : String(err),
        };
      }
    },

    archive(taskId: string): ArchiveResult {
      const task = store.getTask(taskId);
      if (!task) return { kind: "not_found" };
      if (store.isRootTaskId(taskId)) {
        return { kind: "cannot_archive_root" };
      }
      const pendingAccount =
        task.parent_id !== null &&
        tasks?.hasOpenObligation(task.parent_id, taskId) === true;
      let result: ReturnType<typeof store.archiveTask>;
      try {
        result = tasks ? tasks.archiveTask(taskId) : store.archiveTask(taskId);
      } catch (err) {
        return {
          kind: "failed",
          message: `Archive failed: ${errorMessage(err)}`,
        };
      }
      if (!result) return { kind: "not_found" };
      return {
        kind: "ok",
        status: result.status,
        taskId,
        parentId: result.parentId,
        parentPath: result.parentPath,
        pendingAccount,
      };
    },

    unarchive(taskId: string): UnarchiveResult {
      let result: ReturnType<typeof store.unarchiveTask>;
      try {
        result = (tasks ?? store).unarchiveTask(taskId);
      } catch (err) {
        if (/UNIQUE constraint failed/i.test(String(err))) {
          return {
            kind: "conflict",
            reason: "title_conflict",
            message:
              "A task with that title already exists under the original parent",
          };
        }
        return {
          kind: "failed",
          message: `Unarchive failed: ${errorMessage(err)}`,
        };
      }
      if (result.status === "not_found") return { kind: "not_found" };
      if (result.status === "not_archived") return { kind: "not_archived" };
      if (result.status === "conflict") {
        const message = {
          original_parent_unavailable:
            "The original parent is inside an archived tree; restore that tree first",
          title_conflict:
            "A task with that title already exists under the destination parent",
        }[result.reason];
        return { kind: "conflict", reason: result.reason, message };
      }
      return {
        kind: "ok",
        status: result.status,
        taskId,
        parentId: result.parentId,
        parentPath: result.parentPath,
      };
    },

    async cancel(command: CancelTaskCommand): Promise<CancelTaskResult> {
      let resolved: TaskCancelCommand;
      if (command.kind === "host") {
        const task = store.getTask(command.taskId);
        const externalParent = store.getExternalParentLink(command.taskId);
        if (!task || externalParent?.remote_host !== command.hostName) {
          return { kind: "not_found" };
        }
        if (!tasks) {
          return { kind: "ok", status: "idle" };
        }
        resolved = {
          kind: "host",
          taskId: command.taskId,
          actor:
            command.actor.kind === "agent"
              ? {
                  kind: "agent",
                  sourceTaskId: externalParent.remote_task_id,
                  sourceLabel: command.actor.sourceLabel,
                  reason: command.actor.reason,
                }
              : { kind: "user" },
        };
      } else if (store.getTask(command.taskId)) {
        if (!tasks) {
          return { kind: "ok", status: "idle" };
        }
        resolved = { kind: "user", taskId: command.taskId };
      } else {
        if (!tasks || !taskOps || !hasConfiguredHosts?.()) {
          return { kind: "not_found" };
        }
        resolved = { kind: "user", taskId: command.taskId };
      }

      if (!taskOps) {
        throw new Error("Task operations are not configured");
      }

      try {
        const outcome = await taskOps.cancel(resolved);
        return { kind: "ok", status: outcome.status };
      } catch (error) {
        if (error instanceof AgentNotReadyError) {
          return { kind: "agent_not_ready" };
        }
        if (error instanceof TaskNotFoundError) {
          return { kind: "not_found" };
        }
        if (error instanceof TaskRemoteCancelError) {
          if (error.detail.kind === "rejected") {
            return {
              kind: "remote_rejected",
              host: error.host,
              remoteStatus: error.detail.status,
              reason: error.detail.reason,
            };
          }
          return {
            kind: "remote_unknown",
            host: error.host,
            reason: error.detail.reason,
          };
        }
        throw error;
      }
    },

    async delete(input: {
      caller?: TaskServiceCaller;
      taskId: string;
      clientOpId: string | null;
    }): Promise<DeleteTaskResult> {
      const { caller, taskId, clientOpId } = input;
      const isHostScope = caller?.kind === "host";
      const task = store.getTask(taskId);
      if (isHostScope) {
        const externalParent = store.getExternalParentLink(taskId);
        if (!task || externalParent?.remote_host !== caller.name) {
          return { kind: "not_found", taskId };
        }
      } else if (!task) {
        return { kind: "not_found", taskId };
      }

      if (!isHostScope && taskId === store.rootTaskId) {
        return handleExitRootDelete(taskId, clientOpId);
      }

      let affectedStore: {
        affected: ReturnType<Store["deleteTask"]>["affected"];
      };
      try {
        affectedStore = tasks
          ? await tasks.deleteTask(undefined, taskId, {
              ...(isHostScope
                ? { requiredExternalParentHost: caller.name }
                : {}),
            })
          : store.deleteTask(taskId);
      } catch (err) {
        return classifyDeleteError(store, taskId, err, isHostScope);
      }

      for (const entry of affectedStore.affected) {
        broadcast({
          type: "task_deleted",
          taskId: entry.id,
          agentId: entry.agentId,
          ...(entry.id === taskId ? { parentId: task.parent_id } : {}),
          ...(entry.id === taskId && clientOpId ? { clientOpId } : {}),
        });
      }
      return {
        kind: "deleted",
        taskId,
        parentId: task.parent_id,
      };
    },

    isTaskManagerAvailable(): boolean {
      return Boolean(tasks);
    },

    sendCollaborationMessage(
      options: SendCollaborationMessageOptions,
    ): SendCollaborationMessageResult {
      if (!tasks) return { kind: "manager_unavailable" };

      const callerScope = `token:${options.callerTokenName ?? "anonymous"}`;
      const deterministicMessageId =
        options.opId !== null
          ? opIdentity(
              COLLABORATION_MESSAGE_NAMESPACE,
              callerScope,
              options.opId,
            )
          : null;

      let outcome: ReturnType<typeof store.createOrReplayCollaborationMessage>;
      try {
        outcome = store.createOrReplayCollaborationMessage({
          deterministicMessageId,
          sourceTaskId: options.sourceTaskId,
          directTargetTaskId: options.targetTaskId,
          sourceActor: "user",
          body: options.body,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.startsWith("Live task not found")) {
          return { kind: "live_task_not_found", message: msg };
        }
        return { kind: "failed", message: msg };
      }

      switch (outcome.kind) {
        case "source_not_found":
          return { kind: "source_not_found" };
        case "conflict":
          return { kind: "conflict" };
        case "target_not_found":
          return { kind: "target_not_found" };
        case "same_task":
          return { kind: "same_task" };
        case "replayed":
          return {
            kind: "replayed",
            messageId: outcome.message.id,
            deliveryId: outcome.delivery.id,
            status: outcome.delivery.status,
            opId: options.opId,
          };
        case "created": {
          store.updateTaskLastActive(options.sourceTaskId);
          const targetTaskId = outcome.targetTask.id;
          let drained = false;
          return {
            kind: "created",
            messageId: outcome.message.id,
            deliveryId: outcome.delivery.id,
            status: outcome.delivery.status,
            opId: options.opId,
            afterResponse: () => {
              if (drained) return;
              drained = true;
              void tasks.drainCollaborationDeliveries(targetTaskId);
            },
          };
        }
      }
    },
  };
}
