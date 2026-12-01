import { randomUUID } from "node:crypto";
import { AgentUnavailableError } from "../../agent-registry.ts";
import type {
  AgentCaller,
  ArchiveResult,
  DeleteTaskResult,
  SendCollaborationMessageInput,
  SendCollaborationMessageResult,
  TaskUpdateStatus,
  UnarchiveResult,
  UserCaller,
} from "../../api/index.ts";
import { formatSilence } from "../../obligation-controller.ts";
import {
  COLLABORATION_MESSAGE_NAMESPACE,
  opIdentity,
} from "../../op-identity.ts";
import type { Store, TaskDelete } from "../../store/index.ts";
import {
  TaskBusyError,
  TaskNotFoundError,
  type TaskManager,
} from "../../task/index.ts";
import {
  TaskDeleteStateChangedError,
  TaskRemoteDeleteError,
} from "../../task-delete.ts";
import { formatTaskReport } from "../../task-report.ts";
import { errorMessage, type AgentEvent } from "../../types.ts";
import { buildActivationFields } from "./task-reads.ts";

export interface LocalTaskLifecycleDeps {
  store: Store;
  tasks?: TaskManager;
  broadcast: (
    event: AgentEvent,
    options?: { readonly scopeAncestors?: ReadonlySet<string> },
  ) => void;
  assertAgentCaller: (principal: AgentCaller) => void;
}

/**
 * Reconstruct each deleted task's pre-deletion ancestor set (itself + its
 * ancestors) from the `parentId` recorded atomically during deletion plus any
 * still-live ancestors above the deleted root.
 */
function buildDeletedAncestryMap(
  store: Pick<Store, "getTask">,
  affected: readonly TaskDelete[],
): Map<string, Set<string>> {
  const deletedParents = new Map<string, string | null>();
  for (const entry of affected) {
    deletedParents.set(entry.id, entry.parentId);
  }
  const ancestryByTask = new Map<string, Set<string>>();
  for (const entry of affected) {
    const ancestors = new Set<string>();
    let currentId: string | null = entry.id;
    while (currentId !== null && !ancestors.has(currentId)) {
      ancestors.add(currentId);
      if (deletedParents.has(currentId)) {
        currentId = deletedParents.get(currentId) ?? null;
      } else {
        currentId = store.getTask(currentId)?.parent_id ?? null;
      }
    }
    ancestryByTask.set(entry.id, ancestors);
  }
  return ancestryByTask;
}

function classifyDeleteError(
  store: Store,
  taskId: string,
  err: unknown,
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
  if (err instanceof AgentUnavailableError) {
    return { kind: "agent_unavailable", message };
  }
  return { kind: "invalid", message };
}

export function createLocalTaskLifecycle(deps: LocalTaskLifecycleDeps) {
  const { store, tasks, broadcast, assertAgentCaller } = deps;

  function requireTasks(): TaskManager {
    if (!tasks) throw new Error("Task manager not available");
    return tasks;
  }

  async function handleExitRootDelete(
    taskId: string,
    clientOpId: string | null,
  ): Promise<DeleteTaskResult> {
    if (!tasks) return { kind: "manager_unavailable" };
    try {
      const result = await tasks.exitRoot();
      const replacedBy = result.rootTaskId;
      const deletedAncestry = buildDeletedAncestryMap(store, result.affected);
      for (const entry of result.affected) {
        broadcast(
          {
            type: "task_deleted",
            taskId: entry.id,
            agentId: entry.agentId,
            ...(entry.id === taskId ? { parentId: null, replacedBy } : {}),
            ...(entry.id === taskId && clientOpId ? { clientOpId } : {}),
          },
          { scopeAncestors: deletedAncestry.get(entry.id) },
        );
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
      return classifyDeleteError(store, taskId, err);
    }
  }

  function deliverReportSync(report: {
    sourceTaskId: string;
    targetTaskId: string;
    targetIsLocal: boolean;
    sourceLabel: string;
    targetLabel: string;
    body: string;
  }): { drainLocalTargetTaskId?: string } {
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
    const messageId = randomUUID();
    const deliveryId = randomUUID();
    if (
      !store.enqueueReportDelivery({
        id: messageId,
        deliveryId,
        idempotencyKey: `${messageId}:${report.targetTaskId}`,
        sourceTaskId: report.sourceTaskId,
        targetTaskId: report.targetTaskId,
        body: report.body,
      })
    ) {
      return {};
    }
    store.recordCallerSend({
      id: messageId,
      sourceTaskId: report.sourceTaskId,
      directTargetTaskId: report.targetTaskId,
      sourceLabel: report.sourceLabel,
      targetLabel: report.targetLabel,
      body: report.body,
      deliveryId,
    });
    return { drainLocalTargetTaskId: report.targetTaskId };
  }

  return {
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

    async delete(
      caller: UserCaller,
      input: { taskId: string; clientOpId: string | null },
    ): Promise<DeleteTaskResult> {
      const { taskId, clientOpId } = input;
      const task = store.getTask(taskId);
      if (!task) {
        return { kind: "not_found", taskId };
      }

      const externalParent = store.getExternalParentLink(taskId);
      const peerHostName =
        caller.tokenName !== undefined &&
        externalParent?.remote_host === caller.tokenName
          ? caller.tokenName
          : undefined;
      // Root has no external-parent edge, so a peer delete never reaches it.
      if (taskId === store.rootTaskId) {
        return handleExitRootDelete(taskId, clientOpId);
      }

      let affectedStore: {
        affected: ReturnType<Store["deleteTask"]>["affected"];
      };
      try {
        affectedStore = tasks
          ? await tasks.deleteTask(undefined, taskId, {
              ...(peerHostName !== undefined
                ? { requiredExternalParentHost: peerHostName }
                : {}),
            })
          : store.deleteTask(taskId);
      } catch (err) {
        return classifyDeleteError(store, taskId, err);
      }

      const deletedAncestry = buildDeletedAncestryMap(
        store,
        affectedStore.affected,
      );
      for (const entry of affectedStore.affected) {
        broadcast(
          {
            type: "task_deleted",
            taskId: entry.id,
            agentId: entry.agentId,
            ...(entry.id === taskId ? { parentId: task.parent_id } : {}),
            ...(entry.id === taskId && clientOpId ? { clientOpId } : {}),
          },
          { scopeAncestors: deletedAncestry.get(entry.id) },
        );
      }
      return {
        kind: "deleted",
        taskId,
        parentId: task.parent_id,
      };
    },

    sendCollaborationMessage(
      caller: UserCaller,
      options: SendCollaborationMessageInput,
    ): SendCollaborationMessageResult {
      if (!tasks) return { kind: "manager_unavailable" };

      const callerScope = `token:${caller.tokenName ?? "anonymous"}`;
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

    update(command: {
      principal: AgentCaller;
      status: TaskUpdateStatus;
      body: string;
    }): { note?: string } {
      const { principal, status, body } = command;
      assertAgentCaller(principal);
      const taskManager = requireTasks();
      const sourceTaskId = principal.taskId;
      let drainTargetTaskId: string | undefined;
      // `waiting` only records the status. `done` and `blocked` settle the
      // target's open account and are delivered to its source, or fall back to
      // the current parent when no account is open.
      const { silenceWatchMs } = taskManager.settleAgentUpdate(
        sourceTaskId,
        status,
        body,
        ({ targetTaskId, targetIsLocal }) => {
          if (status === "waiting") return;
          assertAgentCaller(principal);
          const text = formatTaskReport(status, body);
          const sourceLabel =
            store.getTask(sourceTaskId)?.title ?? sourceTaskId.slice(0, 8);
          const targetLabel = targetIsLocal
            ? (store.getTask(targetTaskId)?.title ?? targetTaskId.slice(0, 8))
            : targetTaskId.slice(0, 8);
          const delivered = deliverReportSync({
            sourceTaskId,
            targetTaskId,
            targetIsLocal,
            sourceLabel,
            targetLabel,
            body: text,
          });
          if (delivered.drainLocalTargetTaskId) {
            drainTargetTaskId = delivered.drainLocalTargetTaskId;
          }
        },
      );
      if (drainTargetTaskId) {
        void taskManager.drainCollaborationDeliveries(drainTargetTaskId);
      }
      if (silenceWatchMs === undefined) return {};
      return {
        note: `No visible wake source; the requester is notified after ${formatSilence(silenceWatchMs)} without agent activity.`,
      };
    },
  };
}
