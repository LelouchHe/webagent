import type { CollaborationDeliveryStatus } from "../contracts/index.ts";
import type { HostCaller, TaskCancelOutcome, UserCaller } from "./tasks.ts";

export type TaskServiceCaller = UserCaller | HostCaller;

// --- Archive / Unarchive ---

export type ArchiveResult =
  | {
      kind: "ok";
      status: "archived" | "already_archived";
      taskId: string;
      parentId: string | null;
      parentPath: string | null;
      pendingAccount: boolean;
    }
  | { kind: "not_found" }
  | { kind: "cannot_archive_root" }
  | { kind: "failed"; message: string };

export type UnarchiveResult =
  | {
      kind: "ok";
      status: "unarchived";
      taskId: string;
      parentId: string | null;
      parentPath: string | null;
    }
  | { kind: "not_found" }
  | { kind: "not_archived" }
  | {
      kind: "conflict";
      reason: "original_parent_unavailable" | "title_conflict";
      message: string;
    }
  | { kind: "failed"; message: string };

// --- Cancel (HTTP user + host external-edge gate) ---

export type HostCancelActorInput =
  { kind: "user" } | { kind: "agent"; sourceLabel: string; reason: string };

export type CancelTaskCommand =
  | { kind: "user"; taskId: string }
  | {
      kind: "host";
      hostName: string;
      taskId: string;
      actor: HostCancelActorInput;
    };

export type CancelTaskResult =
  | { kind: "ok"; status: TaskCancelOutcome["status"] }
  | { kind: "not_found" }
  | { kind: "agent_not_ready" }
  | {
      kind: "remote_rejected";
      host: string;
      remoteStatus: number;
      reason: string;
    }
  | { kind: "remote_unknown"; host: string; reason: string };

// --- Delete / ExitRoot ---

export interface DeletedRemoteTaskRef {
  host: string;
  taskId: string;
}

export type DeleteTaskResult =
  | {
      kind: "deleted";
      taskId: string;
      parentId: string | null;
    }
  | {
      kind: "root_replaced";
      taskId: string;
      replacedBy: string;
    }
  | { kind: "not_found"; taskId: string }
  | { kind: "manager_unavailable" }
  | { kind: "busy"; failedTaskId: string; message: string }
  | { kind: "agent_unavailable"; message: string }
  | {
      kind: "remote_delete_failed";
      outcome: "rejected" | "unknown";
      code: "remote_delete_rejected" | "remote_delete_unknown";
      host: string;
      failedTaskId: string;
      remoteStatus?: number;
      deletedRemoteTasks: readonly DeletedRemoteTaskRef[];
      message: string;
    }
  | {
      kind: "state_changed";
      code:
        "edge_removed" | "new_remote_child" | "task_busy" | "target_changed";
      failedTaskId: string;
      deletedRemoteTasks: readonly DeletedRemoteTaskRef[];
      message: string;
    }
  | { kind: "invalid"; message: string };

// --- Collaboration message ---

export interface SendCollaborationMessageOptions {
  sourceTaskId: string;
  targetTaskId: string;
  body: string;
  opId: string | null;
  callerTokenName?: string;
}

export type SendCollaborationMessageResult =
  | {
      kind: "created";
      messageId: string;
      deliveryId: string;
      status: CollaborationDeliveryStatus;
      opId: string | null;
      /**
       * One-shot post-response side effect (`void drainCollaborationDeliveries`).
       * Must be invoked by HTTP only after writing the 202 response.
       */
      afterResponse: () => void;
    }
  | {
      kind: "replayed";
      messageId: string;
      deliveryId: string;
      status: CollaborationDeliveryStatus;
      opId: string | null;
    }
  | { kind: "manager_unavailable" }
  | { kind: "source_not_found" }
  | { kind: "target_not_found" }
  | { kind: "conflict" }
  | { kind: "same_task" }
  | { kind: "live_task_not_found"; message: string }
  | { kind: "failed"; message: string };

// --- REST Task Create ---

export interface RestTaskCreateInput {
  cwd?: string;
  inheritFromTaskId?: string;
  source?: string;
  parentId?: string;
  title?: string;
  agentId?: string;
  host?: string;
  opId: string | null;
}

export type RestTaskCreateResult =
  | { kind: "created"; result: import("./tasks.ts").TaskCreateResult }
  | { kind: "manager_unavailable" }
  | { kind: "invalid_input"; message: string };

// --- Service ports ---

export interface TaskMutationService {
  createFromRest(
    caller: TaskServiceCaller,
    input: RestTaskCreateInput,
  ): Promise<RestTaskCreateResult>;
  archive(taskId: string): ArchiveResult;
  unarchive(taskId: string): UnarchiveResult;
  cancel(command: CancelTaskCommand): Promise<CancelTaskResult>;
  delete(input: {
    caller?: TaskServiceCaller;
    taskId: string;
    clientOpId: string | null;
  }): Promise<DeleteTaskResult>;
  isTaskManagerAvailable(): boolean;
  sendCollaborationMessage(
    options: SendCollaborationMessageOptions,
  ): SendCollaborationMessageResult;
}
