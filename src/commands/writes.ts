import type {
  BashBodyReadResult,
  BootstrapResult,
  CancelBashResult,
  ClearBodyReadResult,
  ClearResult,
  PublicPendingPermission,
  SetTitleBodyReadResult,
  SetTitleResult,
  StartBashResult,
  UserCaller,
} from "../api/index.ts";
import type { TaskHost } from "../host/api.ts";

export interface TaskWriteCommands {
  listPermissions(
    caller: UserCaller,
    taskId: string,
  ): Promise<PublicPendingPermission[]>;
  setTitle(
    caller: UserCaller,
    taskId: string,
    readInput: () => Promise<SetTitleBodyReadResult>,
  ): Promise<SetTitleResult>;
  startBash(
    caller: UserCaller,
    taskId: string,
    readInput: () => Promise<BashBodyReadResult>,
  ): Promise<StartBashResult>;
  cancelBash(caller: UserCaller, taskId: string): Promise<CancelBashResult>;
  clear(
    caller: UserCaller,
    taskId: string,
    readInput: () => Promise<ClearBodyReadResult>,
  ): Promise<ClearResult>;
  bootstrap(caller: UserCaller): Promise<BootstrapResult>;
}

export function createTaskWriteCommands(host: TaskHost): TaskWriteCommands {
  return {
    listPermissions(caller, taskId) {
      return host.listPermissions(caller, taskId);
    },

    setTitle(caller, taskId, readInput) {
      return host.setTitle(caller, taskId, readInput);
    },

    startBash(caller, taskId, readInput) {
      return host.startBash(caller, taskId, readInput);
    },

    cancelBash(caller, taskId) {
      return host.cancelBash(caller, taskId);
    },

    clear(caller, taskId, readInput) {
      return host.clear(caller, taskId, readInput);
    },

    bootstrap(caller) {
      return host.bootstrap(caller);
    },
  };
}
