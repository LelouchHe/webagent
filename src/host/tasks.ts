import type {
  TaskCancelHostCommand,
  TaskCreateHostCommand,
  TaskHost,
} from "./api.ts";
import type {
  TaskCancelResult,
  TaskCreateResult,
  TaskListEntry,
  TaskListItem,
} from "../api/index.ts";
import {
  TaskCreateInputError,
  TaskHostNotConfiguredError,
  TaskRemoteCancelError,
  TaskRemoteCreateConfigError,
  TaskRemoteCreatePartialSuccessError,
} from "../api/index.ts";
import type { Store } from "../store/index.ts";
import { AgentNotReadyError, TaskNotFoundError } from "../task/index.ts";
import { buildTaskCreatedSystemMessage } from "../task-created-message.ts";
import type { RemoteChildTaskSummary } from "../types.ts";
import type { LocalTaskHost } from "./local/adapter.ts";
import { recordTaskCancelEvent } from "./local/task-cancel-record.ts";
import type { HostRegistry, RemoteTaskTarget } from "./remote/registry.ts";

export interface RemoteTaskCreateInput {
  opId: string | null;
  agentId: string;
  parentId: string;
  title?: string;
  cwd?: string;
  source: string;
}

export interface RemoteTaskCreateTransport {
  create(
    host: string,
    input: RemoteTaskCreateInput,
    beforeSend?: (attempt: number) => boolean | void,
  ): Promise<TaskCreateResult>;
}

export interface RoutedRemoteHost {
  create?: RemoteTaskCreateTransport["create"];
  hasConnections?: () => boolean;
  listRemoteChildren?: (taskId: string) => Promise<TaskListItem[]>;
  listRemoteChildrenOf?: HostRegistry["listRemoteChildrenOf"];
  resolveRemoteChild?: HostRegistry["resolveRemoteChild"];
  resolveRemoteChildByTaskId?: HostRegistry["resolveRemoteChildByTaskId"];
  cancelRemote?: HostRegistry["cancelRemote"];
  deleteRemote?: HostRegistry["deleteRemote"];
  queryRemote?: HostRegistry["queryRemote"];
  readRemote?: HostRegistry["readRemote"];
}

export type CancelRoute =
  | { kind: "local" }
  | { kind: "remote"; target: RemoteTaskTarget }
  | { kind: "not_found"; taskId: string };

export type CancelRouteCommand =
  | { kind: "host"; taskId: string }
  | { kind: "user"; taskId: string }
  | { kind: "agent"; sourceTaskId: string; targetTaskId: string };

export function resolveCancelTarget(
  command: CancelRouteCommand,
  store: Pick<Store, "getTask">,
  remote?: Pick<
    RoutedRemoteHost,
    "hasConnections" | "resolveRemoteChild" | "resolveRemoteChildByTaskId"
  >,
): CancelRoute {
  if (command.kind === "host") {
    return { kind: "local" };
  }
  if (command.kind === "user") {
    if (!remote?.hasConnections?.()) return { kind: "local" };
    if (store.getTask(command.taskId)) return { kind: "local" };
    const target = remote.resolveRemoteChildByTaskId?.(
      command.taskId,
      (localParentId) => store.getTask(localParentId) !== undefined,
    );
    return target
      ? { kind: "remote", target }
      : { kind: "not_found", taskId: command.taskId };
  }
  const target = remote?.resolveRemoteChild?.(
    command.sourceTaskId,
    command.targetTaskId,
  );
  return target ? { kind: "remote", target } : { kind: "local" };
}

export function createTaskHost(deps: {
  local: LocalTaskHost;
  remote?: RoutedRemoteHost;
  store: Store;
}): TaskHost {
  const { local, remote, store } = deps;
  const deleteRemote: TaskHost["deleteRemote"] =
    remote?.deleteRemote &&
    (remote.hasConnections ? remote.hasConnections() : true)
      ? (host, taskId, beforeSend) =>
          remote.deleteRemote!(host, taskId, beforeSend)
      : undefined;

  return {
    executionAvailable: local.executionAvailable,
    ...(deleteRemote ? { deleteRemote } : {}),
    async list(principal) {
      local.assertAgentCaller(principal);
      const [localItems, remoteItems] = await Promise.all([
        local.list(principal),
        remote?.listRemoteChildren?.(principal.taskId) ?? Promise.resolve([]),
      ]);
      return [...localItems, ...remoteItems];
    },

    async query(command) {
      local.assertAgentCaller(command.principal);
      const { principal, input } = command;
      const target = remote?.resolveRemoteChild?.(
        principal.taskId,
        input.taskId ?? principal.taskId,
      );
      if (target && remote?.queryRemote) {
        return remote.queryRemote(target, input);
      }
      return local.query(command);
    },

    async read(command) {
      local.assertAgentCaller(command.principal);
      const { principal, input } = command;
      const target = remote?.resolveRemoteChild?.(
        principal.taskId,
        input.taskId ?? principal.taskId,
      );
      if (target && remote?.readRemote) {
        return remote.readRemote(target, input);
      }
      return local.read(command);
    },

    async listRestTasks(_caller, input): Promise<TaskListEntry[]> {
      const { publicTasks, externalParents } = local.listRestTasksLocal(input);
      const remoteTasks: RemoteChildTaskSummary[] = (
        (await remote?.listRemoteChildrenOf?.(
          new Set(publicTasks.map((task) => task.id)),
        )) ?? []
      )
        .filter(
          (item): item is typeof item & { host: string } =>
            typeof item.host === "string",
        )
        .map((item) => ({
          id: item.id,
          host: item.host,
          parentId: item.parentTaskId,
          title: item.title ?? null,
          ...(item.workflowStatus !== undefined
            ? { workflowStatus: item.workflowStatus }
            : {}),
          ...(item.unreachable ? { unreachable: true } : {}),
        }));
      return [...publicTasks, ...remoteTasks, ...externalParents];
    },

    getStatus(caller, input) {
      return local.getStatus(caller, input);
    },

    getDetail(caller, input) {
      return local.getDetail(caller, input);
    },

    getSnapshot(_caller, input) {
      return local.getSnapshot(input);
    },

    getEvents(caller, input) {
      return local.getEvents(caller, input);
    },

    listPermissions(_caller, taskId) {
      return local.listPermissions(taskId);
    },

    setTitle(_caller, taskId, readInput) {
      return local.setTitle(taskId, readInput);
    },

    startBash(_caller, taskId, readInput) {
      return local.startBash(taskId, readInput);
    },

    cancelBash(_caller, taskId) {
      return local.cancelBash(taskId);
    },

    clear(_caller, taskId, readInput) {
      return local.clear(taskId, readInput);
    },

    bootstrap(_caller) {
      return local.bootstrap();
    },

    submitPrompt(_caller, options) {
      return local.submitPrompt(options);
    },

    compact(_caller, taskId, readInput, onAccepted) {
      return local.compact(taskId, readInput, onAccepted);
    },

    setConfig(_caller, taskId, configId, readInput) {
      return local.setConfig(taskId, configId, readInput);
    },

    respondPermission(_caller, taskId, requestId, readInput) {
      return local.respondPermission(taskId, requestId, readInput);
    },

    archive(_caller, taskId) {
      return local.archive(taskId);
    },

    unarchive(_caller, taskId) {
      return local.unarchive(taskId);
    },

    delete(caller, input) {
      return local.delete(caller, input);
    },

    sendCollaborationMessage(caller, options) {
      return local.sendCollaborationMessage(caller, options);
    },

    // eslint-disable-next-line complexity -- routed create preserves exact caller fence, remote dispatch, partial-success link recording, and post-create broadcast ordering.
    async create(command: TaskCreateHostCommand): Promise<TaskCreateResult> {
      const { caller, input, target } = command;
      const localParentId =
        caller.kind === "agent"
          ? caller.taskId
          : (input.parentId ?? store.rootTaskId);
      const assertCaller = () => {
        if (caller.kind !== "agent") return;
        local.assertAgentCaller(caller);
        if (
          input.parentId !== caller.taskId ||
          input.inheritFromTaskId !== caller.taskId
        ) {
          throw new Error("target_not_allowed");
        }
      };
      assertCaller();

      const buildCreatedMessage = (
        result: TaskCreateResult,
        remoteHost?: string,
      ) => {
        if (result.externalParent || !localParentId || !input.title) {
          return undefined;
        }
        if (result.task.title === null) {
          throw new Error("task_create_facts_incomplete");
        }
        return buildTaskCreatedSystemMessage({
          taskId: result.task.id,
          taskTitle: result.task.title,
          agentId: result.task.agentId,
          host: remoteHost,
          cwd: result.task.cwd,
          model: result.task.model,
          thinking: result.task.thinking,
        });
      };

      if (target.host === undefined) {
        const localOutcome = await local.create(
          caller,
          { ...input, agentId: target.agentId },
          assertCaller,
        );
        const { result } = localOutcome;
        if (localOutcome.replayed) {
          return caller.kind === "agent"
            ? { ...result, session: undefined }
            : result;
        }
        assertCaller();
        const taskCreated = buildCreatedMessage(result);
        if (taskCreated && localParentId) {
          store.saveEvent(localParentId, "system_message", taskCreated.data, {
            from_ref: caller.kind === "agent" ? "agent" : "user",
          });
        }
        if (caller.kind !== "agent" && result.session?.configOptions.length) {
          local.broadcastConfigUpdate({
            type: "config_option_update",
            taskId: result.task.id,
            configOptions: result.session.configOptions,
          });
        }
        return caller.kind === "agent"
          ? { ...result, session: undefined }
          : result;
      }

      if (input.model) throw new TaskRemoteCreateConfigError("model");
      if (input.thinking) {
        throw new TaskRemoteCreateConfigError("thinking");
      }
      const remoteHost = target.host;
      const agentId = target.agentId;
      if (agentId === undefined) {
        throw new TaskCreateInputError(
          "agent_required",
          "A remote target requires an explicit agent",
        );
      }
      if (!localParentId) throw new Error("parent_not_found");
      if (caller.kind === "user") {
        if (!localParentId.trim()) throw new Error("parent_not_found");
        const localParent = store.getTaskIncludingDeleted(localParentId);
        if (!localParent) {
          if (caller.tokenName !== undefined) {
            throw new TaskCreateInputError(
              "invalid_remote_host",
              "Cannot relay a remote target for an external parent",
            );
          }
          throw new Error("parent_not_found");
        }
        if (localParent.deleted_at !== null) {
          throw new Error("parent_deleted");
        }
      }
      if (!remote?.create) {
        throw new TaskHostNotConfiguredError(remoteHost);
      }
      const verifyBeforeSend = (): boolean => {
        assertCaller();
        return (
          caller.kind !== "user" ||
          store.getParentTask(localParentId) !== undefined
        );
      };
      const result = await remote.create(
        remoteHost,
        {
          opId: input.opId,
          agentId,
          parentId: localParentId,
          ...(input.title === undefined ? {} : { title: input.title }),
          ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
          source: input.source ?? (caller.kind === "agent" ? "agent" : "auto"),
        },
        verifyBeforeSend,
      );
      try {
        assertCaller();
        if (caller.kind === "user" && !store.getParentTask(localParentId)) {
          throw new Error("parent_not_found");
        }
        const taskCreated = buildCreatedMessage(result, remoteHost);
        if (taskCreated) {
          store.recordRemoteChild(localParentId, result.task.id, remoteHost, {
            data: taskCreated.data,
            fromRef: caller.kind === "agent" ? "agent" : "user",
          });
        } else {
          store.recordRemoteChild(localParentId, result.task.id, remoteHost);
        }
      } catch (error) {
        throw new TaskRemoteCreatePartialSuccessError(
          remoteHost,
          result.task.id,
          { cause: error },
        );
      }
      if (caller.kind === "agent") return { ...result, session: undefined };
      if (result.session) {
        return {
          ...result,
          task: { ...result.task, parentId: localParentId },
          session: {
            ...result.session,
            parentAgentId: store.getBindingAgent(localParentId) ?? null,
          },
        };
      }
      return result;
    },

    async cancel(command: TaskCancelHostCommand): Promise<TaskCancelResult> {
      const targetTaskId =
        command.kind === "agent" ? command.targetTaskId : command.taskId;

      const executeHost = async (
        cmd: Extract<TaskCancelHostCommand, { kind: "host" }>,
      ): Promise<TaskCancelResult> => {
        const task = store.getTask(cmd.taskId);
        const externalParent = store.getExternalParentLink(cmd.taskId);
        if (!task || externalParent?.remote_host !== cmd.hostName) {
          return { kind: "not_found", taskId: cmd.taskId };
        }
        if (!local.executionAvailable) {
          return {
            kind: "ok",
            outcome: { accepted: true, taskId: cmd.taskId, status: "idle" },
          };
        }
        const status = await local.cancel(cmd.taskId);
        if (cmd.actor.kind === "agent") {
          const targetTask = store.getTaskIncludingDeleted(cmd.taskId);
          recordTaskCancelEvent({
            store,
            role: "target",
            sourceTaskId: externalParent.remote_task_id,
            sourceLabel: cmd.actor.sourceLabel,
            targetTaskId: cmd.taskId,
            targetLabel: targetTask?.title ?? cmd.taskId.slice(0, 8),
            reason: cmd.actor.reason,
            status,
          });
        }
        return {
          kind: "ok",
          outcome: { accepted: true, taskId: cmd.taskId, status },
        };
      };

      const executeUser = async (
        cmd: Extract<TaskCancelHostCommand, { kind: "user" }>,
      ): Promise<TaskCancelResult> => {
        const localTask = store.getTask(cmd.taskId);
        if (!local.executionAvailable) {
          if (localTask) {
            return {
              kind: "ok",
              outcome: {
                accepted: true,
                taskId: cmd.taskId,
                status: "idle",
              },
            };
          }
          return { kind: "not_found", taskId: cmd.taskId };
        }
        if (!localTask && !remote?.hasConnections?.()) {
          return { kind: "not_found", taskId: cmd.taskId };
        }
        const route = resolveCancelTarget(cmd, store, remote);
        if (route.kind === "not_found") {
          return { kind: "not_found", taskId: cmd.taskId };
        }
        if (route.kind === "local") {
          const status = await local.cancel(cmd.taskId);
          return {
            kind: "ok",
            outcome: { accepted: true, taskId: cmd.taskId, status },
          };
        }
        if (!remote?.cancelRemote) {
          throw new TaskHostNotConfiguredError(route.target.host);
        }
        const status = await remote.cancelRemote(route.target, {
          kind: "user",
        });
        return {
          kind: "ok",
          outcome: { accepted: true, taskId: route.target.taskId, status },
        };
      };

      const executeAgent = async (
        cmd: Extract<TaskCancelHostCommand, { kind: "agent" }>,
      ): Promise<TaskCancelResult> => {
        local.assertAgentCaller(cmd.principal);
        const sourceTaskId = cmd.principal.taskId;
        const route = resolveCancelTarget(
          {
            kind: "agent",
            sourceTaskId,
            targetTaskId: cmd.targetTaskId,
          },
          store,
          remote,
        );
        if (route.kind === "not_found") {
          return { kind: "not_found", taskId: cmd.targetTaskId };
        }
        if (route.kind === "local") {
          const source = store.getTask(sourceTaskId);
          if (!source) return { kind: "not_found", taskId: sourceTaskId };
          const target = store.getTask(cmd.targetTaskId);
          if (!target) return { kind: "not_found", taskId: cmd.targetTaskId };
          if (target.parent_id !== source.id) {
            return { kind: "target_not_allowed" };
          }
          const status = await local.cancel(cmd.targetTaskId);
          local.assertAgentCaller(cmd.principal);
          const sourceTask = store.getTaskIncludingDeleted(sourceTaskId);
          const targetTask = store.getTaskIncludingDeleted(cmd.targetTaskId);
          const sourceLabel = sourceTask?.title ?? sourceTaskId.slice(0, 8);
          const targetLabel = targetTask?.title ?? cmd.targetTaskId.slice(0, 8);
          for (const role of ["source", "target"] as const) {
            recordTaskCancelEvent({
              store,
              role,
              sourceTaskId,
              sourceLabel,
              targetTaskId: cmd.targetTaskId,
              targetLabel,
              reason: cmd.reason,
              status,
            });
          }
          return {
            kind: "ok",
            outcome: { accepted: true, taskId: cmd.targetTaskId, status },
          };
        }

        if (!remote?.cancelRemote) {
          throw new TaskHostNotConfiguredError(route.target.host);
        }
        const sourceTask = store.getTask(sourceTaskId);
        if (!sourceTask) return { kind: "execution_replaced" };
        const remoteSourceLabel = cmd.formatRemoteSourceLabel(
          sourceTask.title,
          sourceTaskId,
        );
        const status = await remote.cancelRemote(
          route.target,
          {
            kind: "agent",
            reason: cmd.reason,
            sourceLabel: remoteSourceLabel,
          },
          () => {
            local.assertAgentCaller(cmd.principal);
          },
        );
        local.assertAgentCaller(cmd.principal);
        const targetLabel =
          store.getRemoteChildTitle(sourceTaskId, route.target.taskId) ??
          route.target.taskId.slice(0, 8);
        recordTaskCancelEvent({
          store,
          role: "source",
          sourceTaskId,
          sourceLabel: remoteSourceLabel,
          targetTaskId: route.target.taskId,
          targetLabel,
          reason: cmd.reason,
          status,
        });
        return {
          kind: "ok",
          outcome: { accepted: true, taskId: route.target.taskId, status },
        };
      };

      try {
        if (command.kind === "host") return await executeHost(command);
        if (command.kind === "user") return await executeUser(command);
        return await executeAgent(command);
      } catch (error) {
        if (error instanceof AgentNotReadyError) {
          return { kind: "agent_not_ready", taskId: targetTaskId };
        }
        if (error instanceof TaskNotFoundError) {
          return { kind: "not_found", taskId: targetTaskId };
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
        if (error instanceof Error) {
          if (error.message === "execution_replaced") {
            return { kind: "execution_replaced" };
          }
          if (error.message === "target_not_allowed") {
            return { kind: "target_not_allowed" };
          }
          if (error.message === "task_not_found") {
            return { kind: "not_found", taskId: targetTaskId };
          }
        }
        throw error;
      }
    },

    async send(command) {
      const {
        principal,
        targetTaskId,
        body,
        matchesExternalParent,
        prepareRemoteSend,
        prepareLocalSend,
      } = command;
      local.assertAgentCaller(principal);
      const target = remote?.resolveRemoteChild?.(
        principal.taskId,
        targetTaskId,
      );
      const externalParent = target
        ? undefined
        : store.getExternalParentLink(principal.taskId);
      const remoteLink = target
        ? {
            remoteRole: "child" as const,
            remoteHost: target.host,
            remoteTaskId: target.taskId,
            targetTitle:
              store.getRemoteChildTitle(principal.taskId, target.taskId) ??
              null,
          }
        : externalParent && matchesExternalParent(externalParent.remote_task_id)
          ? {
              remoteRole: "parent" as const,
              remoteHost: externalParent.remote_host,
              remoteTaskId: externalParent.remote_task_id,
              targetTitle:
                store.getLatestInboundSourceLabel(
                  principal.taskId,
                  externalParent.remote_task_id,
                  "parent",
                  externalParent.remote_host,
                ) ?? null,
            }
          : undefined;
      if (remoteLink) {
        const source = store.getTask(principal.taskId);
        const { sourceLabel, targetLabel } = prepareRemoteSend({
          remoteRole: remoteLink.remoteRole,
          remoteHost: remoteLink.remoteHost,
          remoteTaskId: remoteLink.remoteTaskId,
          sourceExists: Boolean(source),
          sourceTitle: source?.title,
          targetTitle: remoteLink.targetTitle,
        });
        const row = store.enqueueLinkMessage({
          remoteRole: remoteLink.remoteRole,
          remoteHost: remoteLink.remoteHost,
          sourceTaskId: principal.taskId,
          targetTaskId: remoteLink.remoteTaskId,
          sourceLabel,
          targetLabel,
          body,
        });
        return {
          messageId: row.entry_id,
          deliveryId: row.delivery_id ?? undefined,
          targetTaskId: remoteLink.remoteTaskId,
          targetLabel,
          sourceLabel,
        };
      }
      return local.send(principal, targetTaskId, body, prepareLocalSend);
    },

    update(command) {
      return local.update(command);
    },
  };
}
