import type {
  AgentCaller,
  SendCollaborationMessageInput,
  SendCollaborationMessageResult,
  TaskSendCommandResult,
  TaskUpdateCommandResult,
  TaskUpdateStatus,
  UserCaller,
} from "../api/index.ts";
import type { TaskHost } from "../host/api.ts";
import { isDirectRelative } from "../shared/task-relations.ts";

export interface TaskCollaborationCommands {
  sendCollaborationMessage(
    caller: UserCaller,
    options: SendCollaborationMessageInput,
  ): SendCollaborationMessageResult;
  send(
    caller: AgentCaller,
    targetTaskId: string,
    body: string,
  ): Promise<TaskSendCommandResult>;
  update(
    caller: AgentCaller,
    status: TaskUpdateStatus,
    body: string,
  ): Promise<TaskUpdateCommandResult>;
}

export function createTaskCollaborationCommands(
  host: TaskHost,
): TaskCollaborationCommands {
  return {
    sendCollaborationMessage(caller, options) {
      return host.sendCollaborationMessage(caller, options);
    },

    async send(caller, targetTaskId, body) {
      try {
        const data = await host.send({
          principal: caller,
          targetTaskId,
          body,
          matchesExternalParent: (remoteTaskId) =>
            remoteTaskId === targetTaskId,
          prepareRemoteSend: (candidate) => {
            if (!candidate.sourceExists) throw new Error("execution_replaced");
            return {
              sourceLabel: candidate.sourceTitle ?? caller.taskId.slice(0, 8),
              targetLabel:
                candidate.targetTitle ?? candidate.remoteTaskId.slice(0, 8),
            };
          },
          prepareLocalSend: (source, target) => {
            if (!source || !target) throw new Error("task_not_found");
            if (!isDirectRelative(source, target)) {
              throw new Error("target_not_allowed");
            }
            return {
              sourceLabel: source.title ?? source.id.slice(0, 8),
              targetLabel: target.title ?? target.id.slice(0, 8),
            };
          },
        });
        return { kind: "ok", data };
      } catch (error) {
        if (error instanceof Error) {
          if (error.message === "execution_replaced") {
            return { kind: "execution_replaced" };
          }
          if (error.message === "task_not_found") {
            return { kind: "task_not_found" };
          }
          if (error.message === "target_not_allowed") {
            return { kind: "target_not_allowed" };
          }
        }
        throw error;
      }
    },

    async update(caller, status, body) {
      try {
        const outcome = host.update({
          principal: caller,
          status,
          body,
        });
        return { kind: "ok", ...(outcome.note ? { note: outcome.note } : {}) };
      } catch (error) {
        if (error instanceof Error) {
          if (error.message === "execution_replaced") {
            return { kind: "execution_replaced" };
          }
          if (error.message === "task_not_found") {
            return { kind: "task_not_found" };
          }
          if (error.message === "external_parent_link_missing") {
            return { kind: "external_parent_link_missing" };
          }
        }
        throw error;
      }
    },
  };
}
