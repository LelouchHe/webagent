import type {
  AgentCaller,
  SendCollaborationMessageInput,
  SendCollaborationMessageResult,
  TaskSendResult,
  TaskUpdateStatus,
  UserCaller,
} from "../api/index.ts";
import type { TaskHost } from "../host/api.ts";
import { isDirectRelative } from "./relations.ts";

export interface TaskCollaborationCommands {
  sendCollaborationMessage(
    caller: UserCaller,
    options: SendCollaborationMessageInput,
  ): SendCollaborationMessageResult;
  send(
    caller: AgentCaller,
    targetTaskId: string,
    body: string,
  ): Promise<TaskSendResult>;
  update(
    caller: AgentCaller,
    status: TaskUpdateStatus,
    body: string,
  ): Promise<{ note?: string }>;
}

export function createTaskCollaborationCommands(
  host: TaskHost,
): TaskCollaborationCommands {
  return {
    sendCollaborationMessage(caller, options) {
      return host.sendCollaborationMessage(caller, options);
    },

    async send(caller, targetTaskId, body) {
      return host.send({
        principal: caller,
        targetTaskId,
        body,
        matchesExternalParent: (remoteTaskId) => remoteTaskId === targetTaskId,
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
    },

    async update(caller, status, body) {
      return host.update({
        principal: caller,
        status,
        body,
      });
    },
  };
}
