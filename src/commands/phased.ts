import type {
  CompactBodyReadResult,
  CompactResult,
  PermissionResponseBodyReadResult,
  RespondPermissionResult,
  SetConfigBodyReadResult,
  SetConfigResult,
  SubmitPromptOptions,
  UserCaller,
} from "../api/index.ts";
import type { TaskHost } from "../host/api.ts";

export interface TaskPhasedCommands {
  submitPrompt(caller: UserCaller, options: SubmitPromptOptions): Promise<void>;
  compact(
    caller: UserCaller,
    taskId: string,
    readInput: () => Promise<CompactBodyReadResult>,
    onAccepted: () => void,
  ): Promise<CompactResult>;
  setConfig(
    caller: UserCaller,
    taskId: string,
    configId: string,
    readInput: () => Promise<SetConfigBodyReadResult>,
  ): Promise<SetConfigResult>;
  respondPermission(
    caller: UserCaller,
    taskId: string,
    requestId: string,
    readInput: () => Promise<PermissionResponseBodyReadResult>,
  ): Promise<RespondPermissionResult>;
}

export function createTaskPhasedCommands(host: TaskHost): TaskPhasedCommands {
  return {
    submitPrompt(caller, options) {
      return host.submitPrompt(caller, options);
    },

    compact(caller, taskId, readInput, onAccepted) {
      return host.compact(caller, taskId, readInput, onAccepted);
    },

    setConfig(caller, taskId, configId, readInput) {
      return host.setConfig(caller, taskId, configId, readInput);
    },

    respondPermission(caller, taskId, requestId, readInput) {
      return host.respondPermission(caller, taskId, requestId, readInput);
    },
  };
}
