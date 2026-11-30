import type {
  TaskCancelHostCommand,
  TaskCancelHostOutcome,
  TaskCreateHostCommand,
  TaskCreateHostOutcome,
  TaskHost,
} from "./api.ts";
import type {
  TaskCreateResult,
  TaskListEntry,
  TaskListItem,
} from "../api/index.ts";
import {
  TaskCreateInputError,
  TaskHostNotConfiguredError,
  TaskRemoteCreateConfigError,
} from "../api/index.ts";
import type { Store } from "../store/index.ts";
import { TaskNotFoundError } from "../task/index.ts";
import type { RemoteChildTaskSummary } from "../types.ts";
import type { LocalTaskHost } from "./local/adapter.ts";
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
  create(host: string, input: RemoteTaskCreateInput): Promise<TaskCreateResult>;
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

    async create(
      command: TaskCreateHostCommand,
    ): Promise<TaskCreateHostOutcome> {
      if (command.target.host === undefined) {
        const localOutcome = await local.create(
          command.caller,
          {
            ...command.input,
            agentId: command.target.agentId,
          },
          command.assertCaller,
        );
        return {
          kind: "local",
          replayed: localOutcome.replayed,
          result: localOutcome.result,
        };
      }
      if (command.input.model) throw new TaskRemoteCreateConfigError("model");
      if (command.input.thinking) {
        throw new TaskRemoteCreateConfigError("thinking");
      }
      const host = command.target.host;
      const agentId = command.target.agentId;
      if (agentId === undefined) {
        throw new TaskCreateInputError(
          "agent_required",
          "A remote target requires an explicit agent",
        );
      }
      if (!command.parentId) throw new Error("parent_not_found");
      command.assertRemoteCaller();
      if (!remote?.create) {
        throw new TaskHostNotConfiguredError(host);
      }
      const result = await remote.create(host, {
        opId: command.input.opId,
        agentId,
        parentId: command.parentId,
        ...(command.input.title === undefined
          ? {}
          : { title: command.input.title }),
        ...(command.input.cwd === undefined ? {} : { cwd: command.input.cwd }),
        source:
          command.input.source ??
          (command.caller.kind === "agent" ? "agent" : "auto"),
      });
      return {
        kind: "remote",
        host,
        result,
      };
    },

    async cancel(
      command: TaskCancelHostCommand,
    ): Promise<TaskCancelHostOutcome> {
      if (command.kind === "host") {
        const status = await local.cancel(command.taskId);
        return { kind: "local", taskId: command.taskId, status };
      }
      const route = resolveCancelTarget(command, store, remote);
      if (route.kind === "not_found") {
        throw new TaskNotFoundError(route.taskId);
      }
      if (route.kind === "local") {
        if (command.kind === "agent") {
          command.prepareLocal();
          const status = await local.cancel(command.targetTaskId);
          return { kind: "local", taskId: command.targetTaskId, status };
        }
        const status = await local.cancel(command.taskId);
        return { kind: "local", taskId: command.taskId, status };
      }
      if (!remote?.cancelRemote) {
        throw new TaskHostNotConfiguredError(route.target.host);
      }
      if (command.kind === "user") {
        const status = await remote.cancelRemote(route.target, {
          kind: "user",
        });
        return { kind: "remote", taskId: route.target.taskId, status };
      }
      const { sourceLabel } = command.prepareRemote();
      const status = await remote.cancelRemote(
        route.target,
        {
          kind: "agent",
          reason: command.reason,
          sourceLabel,
        },
        command.beforeSend,
      );
      return { kind: "remote", taskId: route.target.taskId, status };
    },

    async send(command) {
      const {
        principal,
        targetTaskId,
        body,
        matchesExternalParent,
        prepareRemoteSend,
        prepareLocalSend,
        recordLocalSend,
      } = command;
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
          kind: "remote",
          result: {
            messageId: row.entry_id,
            deliveryId: row.delivery_id ?? undefined,
            targetTaskId: remoteLink.remoteTaskId,
            targetLabel,
            sourceLabel,
          },
        };
      }
      const result = await local.send(
        principal,
        targetTaskId,
        body,
        prepareLocalSend,
        recordLocalSend,
      );
      return { kind: "local", result };
    },

    deliverReport(report) {
      if (!report.targetIsLocal) {
        const link = store.getExternalParentLink(report.sourceTaskId);
        if (link?.remote_task_id !== report.targetTaskId) {
          throw new Error("external_parent_link_missing");
        }
        store.enqueueLinkReport({
          remoteRole: "parent",
          remoteHost: link.remote_host,
          sourceTaskId: report.sourceTaskId,
          targetTaskId: report.targetTaskId,
          sourceLabel: report.sourceLabel,
          body: report.body,
        });
        return {};
      }
      return local.deliverReport(report);
    },
  };
}
