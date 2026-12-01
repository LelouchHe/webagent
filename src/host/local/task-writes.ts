import { AgentUnavailableError } from "../../agent-registry.ts";
import type {
  BootstrapResult,
  BootstrapTaskResult,
  ClearBodyReadResult,
  ClearResult,
  SetConfigBodyReadResult,
  SetConfigResult,
  SetTitleBodyReadResult,
  SetTitleResult,
} from "../../api/index.ts";
import { validateTaskTitle } from "../../shared/task-title.ts";
import { isEmptyExecutionSlot, type Store } from "../../store/index.ts";
import {
  TaskBusyError,
  TaskNotFoundError,
  type TaskManager,
} from "../../task/index.ts";
import { errorMessage, type AgentEvent } from "../../types.ts";
import { buildActivationFields } from "./task-reads.ts";

export interface LocalTaskWritesDeps {
  store: Store;
  tasks?: TaskManager;
  agentIds?: readonly string[];
  broadcast: (event: AgentEvent) => void;
}

export function createLocalTaskWrites(deps: LocalTaskWritesDeps) {
  const { store, tasks, broadcast } = deps;
  const agentDirectory = (): Array<{ id: string }> =>
    (deps.agentIds ?? []).map((id) => ({ id }));

  // Single-flight bootstrap promise scoped to this local host instance.
  let bootstrapTaskPromise: Promise<
    Omit<BootstrapTaskResult, "agents" | "defaultAgentId">
  > | null = null;

  return {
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
      let activeLease = tasks.authority.leaseFor(taskId);
      const inFlightResume = tasks.getPendingResume(taskId);
      const isExecutionCurrent = () =>
        tasks.authority.accepts(activeLease) &&
        store.getBindingAgent(taskId) === execution.agentId;
      const adoptMaterialization = (
        materialized: Awaited<ReturnType<TaskManager["ensureResumed"]>>,
      ) => {
        if (
          activeLease &&
          materialized?.fromGeneration === activeLease.generation
        ) {
          activeLease = materialized.lease;
        }
      };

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

      try {
        if (!isExecutionCurrent() && inFlightResume) {
          adoptMaterialization(await inFlightResume);
        }
        if (!isExecutionCurrent()) {
          return { kind: "execution_replaced" };
        }
        adoptMaterialization(
          await tasks.ensureResumed(execution.bridge, taskId),
        );
      } catch (err) {
        return {
          kind: "resume_failed",
          message: `Failed to resume task: ${errorMessage(err)}`,
        };
      }

      if (!isExecutionCurrent()) {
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
  };
}
