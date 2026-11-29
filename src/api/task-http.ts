import type { AgentCommandSnapshot, ConfigOption } from "../types.ts";

export interface PublicPendingPermission {
  requestId: string;
  toolName: string;
  title: string;
  options: Array<{ optionId: string; label: string; kind?: string }>;
}
import type { CollaborationDeliveryStatus } from "../shared/delivery-status.ts";
import type { TaskWorkflowStatus } from "./tasks.ts";
import type { HostCaller, TaskCancelOutcome, UserCaller } from "./tasks.ts";

export type HttpTaskCaller = UserCaller | HostCaller;

// --- Prompt ---

export interface PromptAttachmentRef {
  kind: "image" | "file";
  attachmentId: string;
  displayName: string;
  mimeType: string;
}

export interface PromptBodyInput {
  text?: string;
  attachments?: unknown;
}

export type PromptBodyReadResult =
  | { kind: "ok"; body: PromptBodyInput }
  | { kind: "invalid_json" }
  | { kind: "aborted" };

export interface PromptCancellationAdapter {
  /**
   * Invoked synchronously right after prompt reservation succeeds and before
   * `ensureResumed`. The caller wires socket close/abort/finish to `release`.
   */
  onReserved: (release: () => void) => void;
  isAborted: () => boolean;
}

export interface SubmitPromptOptions {
  taskId: string;
  opId: string | null;
  readInput: () => Promise<PromptBodyReadResult>;
  /**
   * Invoked synchronously at the exact baseline response point — before the
   * `finally` block releases an untransferred prompt reservation.
   */
  respond: (result: SubmitPromptResult) => void;
  /** Present only for non-ops-claimed requests; omitted when ops-claimed. */
  cancellation?: PromptCancellationAdapter;
}

export type SubmitPromptResult =
  | { kind: "accepted" }
  | { kind: "aborted" }
  | { kind: "not_found" }
  | { kind: "manager_unavailable" }
  | { kind: "agent_unavailable"; message: string }
  | { kind: "busy"; busyKind: "agent" | "bash" | null }
  | { kind: "resume_failed"; message: string }
  | { kind: "cancelled_before_start" }
  | { kind: "invalid_input"; message: string }
  | { kind: "unknown_command"; command: string; prefix: "//" };

// --- Bash ---

export type BashBodyReadResult =
  { kind: "ok"; command?: string } | { kind: "invalid_json" };

export type StartBashResult =
  | { kind: "accepted" }
  | { kind: "not_found" }
  | { kind: "manager_unavailable" }
  | { kind: "already_running" }
  | { kind: "invalid_input"; message: string };

export type CancelBashResult = { kind: "ok" } | { kind: "not_found" };

// --- Config ---

export type SetConfigBodyReadResult =
  { kind: "ok"; value?: string | boolean } | { kind: "invalid_json" };

export type SetConfigResult =
  | { kind: "ok"; configOptions: ConfigOption[] }
  | { kind: "not_found" }
  | { kind: "manager_unavailable" }
  | { kind: "agent_unavailable"; message: string }
  | { kind: "invalid_input"; message: string }
  | { kind: "execution_replaced" }
  | { kind: "resume_failed"; message: string }
  | { kind: "failed"; message: string };

// --- Title ---

export type SetTitleBodyReadResult =
  { kind: "ok"; value?: string } | { kind: "invalid_json" };

export type SetTitleResult =
  | { kind: "ok"; title: string }
  | { kind: "not_found" }
  | { kind: "invalid_input"; message: string };

// --- Bootstrap ---

export interface BootstrapTaskResult {
  id: string;
  cwd: string | undefined;
  cwdDisplay: string | undefined;
  parentId: string | null;
  parentAgentId: string | null;
  agentId: string | null;
  title: string | null;
  source: string;
  configOptions: ConfigOption[];
  agentCommands: AgentCommandSnapshot;
  created: boolean;
  agents: Array<{ id: string }>;
  defaultAgentId: string;
}

export type BootstrapResult =
  | { kind: "ok"; data: BootstrapTaskResult }
  | { kind: "manager_unavailable" }
  | { kind: "failed"; message: string };

// --- Compact ---

export type CompactBodyReadResult =
  { kind: "ok"; prompt?: unknown } | { kind: "invalid_json" };

export type CompactResult =
  | { kind: "accepted" }
  | { kind: "not_found" }
  | { kind: "invalid_input"; message: string }
  | { kind: "manager_unavailable" }
  | { kind: "agent_unavailable"; message: string }
  | { kind: "agent_not_ready" }
  | { kind: "resume_failed"; message: string }
  | { kind: "busy"; message: string; busyKind?: "agent" | "bash" | null }
  | { kind: "already_pending" }
  | { kind: "session_unavailable" };

// --- Clear ---

export type ClearBodyReadResult =
  { kind: "ok"; cwd?: string; agentId?: unknown } | { kind: "invalid_json" };

export interface ClearTaskOutput {
  id: string;
  cwd: string | undefined;
  cwdDisplay: string | undefined;
  parentId: string | null;
  parentAgentId: string | null;
  agentId: string | null;
  title: string | null;
  source: string;
  configOptions: ConfigOption[];
  agentCommands: AgentCommandSnapshot;
}

export type ClearResult =
  | { kind: "ok"; data: ClearTaskOutput }
  | { kind: "not_found"; message?: string }
  | { kind: "manager_unavailable" }
  | { kind: "busy"; message: string }
  | { kind: "invalid_input"; message: string }
  | { kind: "agent_unavailable"; message: string; agentId: string };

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

export type HttpCancelCommand =
  | { kind: "user"; taskId: string }
  | {
      kind: "host";
      hostName: string;
      taskId: string;
      actor: HostCancelActorInput;
    };

export type HttpCancelResult =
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

// --- Permissions ---

export type PermissionResponseBodyReadResult =
  | { kind: "ok"; optionId?: string; denied?: boolean }
  | { kind: "invalid_json" };

export type RespondPermissionResult =
  | { kind: "ok" }
  | { kind: "not_found" }
  | { kind: "task_mismatch" }
  | { kind: "agent_not_ready" }
  | { kind: "invalid_input"; message: string }
  | { kind: "execution_replaced" };

// --- Collaboration message ---

export type CollaborationMessageBodyReadResult =
  | { kind: "ok"; targetTaskId: string; body: string; opId: string | null }
  | { kind: "invalid_op_id" }
  | { kind: "invalid_body" };

export interface SendCollaborationMessageOptions {
  sourceTaskId: string;
  callerTokenName?: string;
  readInput: () => Promise<CollaborationMessageBodyReadResult>;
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
  | { kind: "invalid_op_id" }
  | { kind: "invalid_body" }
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

// --- Reads ---

export interface RestTaskListInput {
  source?: string;
  agentId?: string;
  archived: boolean;
}

export interface TaskStatusResult {
  busy: boolean;
  busyKind: "agent" | "bash" | null;
  pendingPermissions: PublicPendingPermission[];
  title: string | null;
  workflowStatus: TaskWorkflowStatus;
  executionState: "idle" | "agent" | "bash";
  lastEventAt: string | null;
  lastAgentActivityAt: string | null;
}

export type GetTaskStatusResult =
  { kind: "ok"; data: TaskStatusResult } | { kind: "not_found" };

export interface TaskDetailResult {
  id: string;
  cwd: string | undefined;
  cwdDisplay: string | undefined;
  parentId: string | null;
  parentAgentId: string | null;
  agentId: string | null;
  title: string | null;
  source: string;
  model: string | null;
  mode: string | null;
  workflowStatus: TaskWorkflowStatus;
  archived: boolean;
  configOptions: ConfigOption[];
}

export type GetTaskDetailResult =
  { kind: "ok"; data: TaskDetailResult } | { kind: "not_found" };

export type GetTaskSnapshotResult =
  | { kind: "ok"; data: Record<string, unknown> }
  | { kind: "not_found" }
  | { kind: "manager_unavailable" };

export interface GetTaskEventsInput {
  caller?: HttpTaskCaller;
  taskId: string;
  excludeThinking: boolean;
  afterSeq?: number;
  beforeSeq?: number;
  upToSeq?: number;
  text?: string;
  limit?: number;
}

export type GetTaskEventsResult =
  { kind: "ok"; data: Record<string, unknown> } | { kind: "not_found" };

// --- Service ports ---

export interface TaskPromptService {
  submitPrompt(options: SubmitPromptOptions): Promise<void>;
}

export interface TaskBashService {
  startBash(
    taskId: string,
    readInput: () => Promise<BashBodyReadResult>,
  ): Promise<StartBashResult>;
  cancelBash(taskId: string): CancelBashResult;
}

export interface TaskCompactService {
  compact(
    taskId: string,
    readInput: () => Promise<CompactBodyReadResult>,
    /**
     * Invoked synchronously right after launching the background compaction
     * chain — before any microtask continuation of `promptForText` can run.
     */
    onAccepted: () => void,
  ): Promise<CompactResult>;
}

export interface TaskPermissionService {
  listPermissions(taskId: string): PublicPendingPermission[];
  respondPermission(
    taskId: string,
    requestId: string,
    readInput: () => Promise<PermissionResponseBodyReadResult>,
  ): Promise<RespondPermissionResult>;
}

export interface TaskMutationService {
  createFromRest(
    caller: HttpTaskCaller,
    input: RestTaskCreateInput,
  ): Promise<RestTaskCreateResult>;
  setConfig(
    taskId: string,
    configId: string,
    readInput: () => Promise<SetConfigBodyReadResult>,
  ): Promise<SetConfigResult>;
  setTitle(
    taskId: string,
    readInput: () => Promise<SetTitleBodyReadResult>,
  ): Promise<SetTitleResult>;
  bootstrap(): Promise<BootstrapResult>;
  clear(
    taskId: string,
    readInput: () => Promise<ClearBodyReadResult>,
  ): Promise<ClearResult>;
  archive(taskId: string): ArchiveResult;
  unarchive(taskId: string): UnarchiveResult;
  cancel(command: HttpCancelCommand): Promise<HttpCancelResult>;
  delete(input: {
    caller?: HttpTaskCaller;
    taskId: string;
    clientOpId: string | null;
  }): Promise<DeleteTaskResult>;
  sendCollaborationMessage(
    options: SendCollaborationMessageOptions,
  ): Promise<SendCollaborationMessageResult>;
}

export interface TaskReadService {
  listRestTasks(input: RestTaskListInput): Promise<unknown[]>;
  getStatus(input: {
    caller?: HttpTaskCaller;
    taskId: string;
  }): GetTaskStatusResult;
  getDetail(input: {
    caller?: HttpTaskCaller;
    taskId: string;
    warm: boolean;
  }): GetTaskDetailResult;
  getSnapshot(input: { taskId: string; warm: boolean }): GetTaskSnapshotResult;
  getEvents(input: GetTaskEventsInput): GetTaskEventsResult;
}
