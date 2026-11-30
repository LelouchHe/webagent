import type { AgentCommandSnapshot, ConfigOption } from "../contracts/index.ts";
import type {
  TaskUpdateStatus,
  WorkflowStatus,
} from "../shared/workflow-status.ts";
import type {
  ArchiveResult,
  BashBodyReadResult,
  BootstrapResult,
  CancelBashResult,
  ClearBodyReadResult,
  ClearResult,
  CompactBodyReadResult,
  CompactResult,
  DeleteTaskResult,
  GetTaskDetailResult,
  GetTaskEventsInput,
  GetTaskEventsResult,
  GetTaskSnapshotResult,
  GetTaskStatusResult,
  HostCancelActorInput,
  PermissionResponseBodyReadResult,
  PublicPendingPermission,
  RespondPermissionResult,
  RestTaskCreateInput,
  RestTaskCreateResult,
  RestTaskListInput,
  SendCollaborationMessageInput,
  SendCollaborationMessageResult,
  SetConfigBodyReadResult,
  SetConfigResult,
  SetTitleBodyReadResult,
  SetTitleResult,
  StartBashResult,
  SubmitPromptOptions,
  TaskCancelResult,
  TaskListEntry,
  UnarchiveResult,
} from "./task-commands.ts";

export type { TaskUpdateStatus };
export type TaskWorkflowStatus = WorkflowStatus;

export interface TaskHistoryRow {
  seq: number;
  type: string;
  bytes: number;
  group?: string;
  title?: string;
  contentShape?: "unknown";
  field?: string;
  text?: string;
  unprojected?: true;
}

export interface TaskListItem {
  id: string;
  title?: string | null;
  relation: "self" | "parent" | "child";
  /**
   * Lifecycle status of the Task's last turn, matching `task_query`'s
   * `workflowStatus`. `done` is per turn, not a lifecycle terminal.
   */
  workflowStatus?: TaskWorkflowStatus;
  /**
   * Live execution source from the runtime: `agent` while an ACP turn or
   * delivery is running, `bash` while a user shell command owns the task, and
   * `idle` otherwise. Distinct from `workflowStatus`, which is the last typed
   * report, not execution truth.
   */
  executionState?: "idle" | "agent" | "bash";
  /**
   * ISO-8601 time of the Task's latest qualifying agent-runtime event, or
   * null when none has been observed. Unlike `lastEventAt`, it ignores user
   * and system events, so it is a silence signal for a running turn.
   */
  lastAgentActivityAt?: string | null;
  /**
   * `created_at` of the Task's most recent persisted event, any type — the
   * Task's own activity clock. Rendered as ISO-8601 UTC with an explicit `Z`,
   * like every other MCP timestamp. `null` when the Task has no persisted
   * events yet. It is a lag signal, not proof of work: a long silent tool call
   * can look stale while the Task is still running.
   */
  lastEventAt?: string | null;
  host?: string | null;
  unreachable?: true;
}

export interface TaskQueryInput {
  taskId?: string;
  text?: string;
  range?: [number, number];
}

export interface TaskQueryResult {
  taskId: string;
  maxSeq: number;
  rows: TaskHistoryRow[];
}

export interface TaskReadInput {
  taskId?: string;
  seqs: number[];
}

export interface TaskReadRow {
  seq: number;
  type: string;
  at: string;
  from: string;
  data: unknown;
}

export interface TaskReadResult {
  taskId: string;
  rows: TaskReadRow[];
}

export const MAX_HOST_CANCEL_SOURCE_LABEL_LENGTH = 256;

export interface TaskCancelOutcome {
  accepted: true;
  taskId: string;
  status: "idle" | "cancelling" | "cancelled" | "superseded";
}

export interface TaskSendResult {
  messageId: string;
  deliveryId?: string;
  targetTaskId: string;
  targetLabel: string;
  sourceLabel: string;
}

export type TaskCancelCommand =
  | {
      kind: "user";
      taskId: string;
    }
  | {
      kind: "agent";
      principal: AgentCaller;
      targetTaskId: string;
      reason: string;
    }
  | {
      kind: "host";
      hostName: string;
      taskId: string;
      actor: HostCancelActorInput;
    };

export type TaskRemoteCancelErrorDetail =
  | { kind: "rejected"; status: number; reason: string }
  | { kind: "unknown"; reason: string };

export class TaskRemoteCancelError extends Error {
  readonly host: string;
  readonly detail: TaskRemoteCancelErrorDetail;

  constructor(
    host: string,
    detail: TaskRemoteCancelErrorDetail,
    options?: ErrorOptions,
  ) {
    super(
      detail.kind === "rejected"
        ? `Remote task cancel rejected by ${host}: ${detail.reason}`
        : `Remote task cancel result is unknown for ${host}: ${detail.reason}`,
      options,
    );
    this.name = "TaskRemoteCancelError";
    this.host = host;
    this.detail = detail;
  }
}

export interface TaskCreateInput {
  title?: string;
  cwd?: string;
  agentId?: string;
  host?: string;
  model?: string;
  thinking?: string;
  parentId?: string;
  inheritFromTaskId?: string;
  source?: string;
  opId: string | null;
  workflowStatus?: TaskWorkflowStatus;
}

export interface AgentCaller {
  readonly kind: "agent";
  readonly taskId: string;
  readonly agentId: string;
  readonly generation: number | null;
}

export interface UserCaller {
  readonly kind: "user";
  readonly tokenName?: string;
}

export interface HostCaller {
  readonly kind: "host";
  readonly name: string;
}

export type Caller = AgentCaller | UserCaller | HostCaller;
export type TaskCreateCaller = Caller;

abstract class CreateError extends Error {}

export class TaskAgentNotConfiguredError extends CreateError {
  readonly kind = "agent_not_configured";
  readonly agentId: string;

  constructor(agentId: string) {
    super("agent_not_configured");
    this.name = "TaskAgentNotConfiguredError";
    this.agentId = agentId;
  }
}

export class TaskAgentStartError extends CreateError {
  readonly kind = "agent_start";
  readonly agentId: string;
  readonly reason: string;
  readonly unavailable: boolean;

  constructor(
    agentId: string,
    reason: string,
    unavailable: boolean,
    options?: ErrorOptions,
  ) {
    super("agent_start_failed", options);
    this.name = "TaskAgentStartError";
    this.agentId = agentId;
    this.reason = reason;
    this.unavailable = unavailable;
  }
}

export class TaskCreateConfigError extends CreateError {
  readonly kind = "config";
  readonly reason: "unsupported" | "invalid";
  readonly logicalId: "model" | "thinking";
  readonly agentId: string;
  readonly requestedValue: string;
  readonly supportedValues: readonly string[];
  readonly currentValue: string | null;

  constructor(
    details: {
      reason: "unsupported" | "invalid";
      logicalId: "model" | "thinking";
      agentId: string;
      requestedValue: string;
      supportedValues: readonly string[];
      currentValue: string | null;
    },
    options?: ErrorOptions,
  ) {
    super("task_config_override_failed", options);
    this.name = "TaskCreateConfigError";
    this.reason = details.reason;
    this.logicalId = details.logicalId;
    this.agentId = details.agentId;
    this.requestedValue = details.requestedValue;
    this.supportedValues = details.supportedValues;
    this.currentValue = details.currentValue;
  }
}

export interface TaskCreateResult {
  task: {
    id: string;
    title: string | null;
    agentId: string;
    cwd: string;
    model: string | null;
    thinking: string | null;
    parentId: string | null;
    workflowStatus: TaskWorkflowStatus;
    source: string;
  };
  session?: {
    cwdDisplay: string;
    parentAgentId: string | null;
    configOptions: ConfigOption[];
    agentCommands: AgentCommandSnapshot;
  };
}

export class TaskHostNotConfiguredError extends CreateError {
  readonly kind = "host_not_configured";
  readonly host: string;

  constructor(host: string) {
    super("host_not_configured");
    this.name = "TaskHostNotConfiguredError";
    this.host = host;
  }
}

export class TaskRemoteCreateRejectedError extends CreateError {
  readonly kind = "rejected";
  readonly host: string;
  readonly status: number;
  readonly reason: string;

  constructor(
    host: string,
    status: number,
    reason: string,
    options?: ErrorOptions,
  ) {
    super("remote_task_create_rejected", options);
    this.name = "TaskRemoteCreateRejectedError";
    this.host = host;
    this.status = status;
    this.reason = reason;
  }
}

export class TaskRemoteCreateUnknownError extends CreateError {
  readonly kind = "unknown";
  readonly host: string;
  readonly reason: string;

  constructor(host: string, reason: string, options?: ErrorOptions) {
    super("remote_task_create_result_unknown", options);
    this.name = "TaskRemoteCreateUnknownError";
    this.host = host;
    this.reason = reason;
  }
}

export class TaskRemoteCreateNotSentError extends CreateError {
  readonly kind = "not_sent";
  readonly host: string;
  readonly reason: string;

  constructor(host: string, reason: string, options?: ErrorOptions) {
    super("remote_task_create_not_sent", options);
    this.name = "TaskRemoteCreateNotSentError";
    this.host = host;
    this.reason = reason;
  }
}

export class TaskRemoteCreatePartialSuccessError extends CreateError {
  readonly kind = "partial_success";
  readonly host: string;
  readonly remoteTaskId: string;

  constructor(host: string, remoteTaskId: string, options?: ErrorOptions) {
    super("remote_task_create_partial_success", options);
    this.name = "TaskRemoteCreatePartialSuccessError";
    this.host = host;
    this.remoteTaskId = remoteTaskId;
  }
}

export class TaskRemoteCreateConfigError extends CreateError {
  readonly kind = "remote_config";
  readonly logicalId: "model" | "thinking";

  constructor(logicalId: "model" | "thinking") {
    super("remote_task_create_config_unsupported");
    this.name = "TaskRemoteCreateConfigError";
    this.logicalId = logicalId;
  }
}

export class TaskCreateInputError extends CreateError {
  readonly kind = "input";
  readonly code: string;
  readonly clientMessage: string;

  constructor(code: string, clientMessage: string) {
    super(code);
    this.name = "TaskCreateInputError";
    this.code = code;
    this.clientMessage = clientMessage;
  }
}

export class TaskCreateConflictError extends CreateError {
  readonly kind = "conflict";

  constructor(message = "create_op_conflict") {
    super(message);
    this.name = "TaskCreateConflictError";
  }
}

export class TaskCreateDeletedError extends CreateError {
  readonly kind = "deleted";

  constructor(message = "target_deleted") {
    super(message);
    this.name = "TaskCreateDeletedError";
  }
}

export type TaskCreateError =
  | TaskAgentNotConfiguredError
  | TaskAgentStartError
  | TaskCreateConfigError
  | TaskCreateConflictError
  | TaskCreateDeletedError
  | TaskCreateInputError
  | TaskHostNotConfiguredError
  | TaskRemoteCreateConfigError
  | TaskRemoteCreateRejectedError
  | TaskRemoteCreateNotSentError
  | TaskRemoteCreateUnknownError
  | TaskRemoteCreatePartialSuccessError;

export function isTaskCreateError(error: unknown): error is TaskCreateError {
  return error instanceof CreateError;
}

export type TaskHistoryErrorDetail =
  | {
      kind: "query_response_too_large";
      requiredBytes: number;
      limitBytes: number;
      maxSeq: number;
      hintRange: [number, number];
    }
  | {
      kind: "read_response_too_large";
      requiredBytes: number;
      limitBytes: number;
      seqs: number[];
    }
  | { kind: "unknown_seq"; missing: number[] }
  | { kind: "too_many_seqs"; limit: number };

export class TaskHistoryError extends Error {
  readonly detail: TaskHistoryErrorDetail;

  constructor(detail: TaskHistoryErrorDetail, message: string) {
    super(message);
    this.name = "TaskHistoryError";
    this.detail = detail;
  }
}

export type TaskListCommandResult =
  | { kind: "ok"; items: TaskListItem[] }
  | { kind: "execution_replaced" }
  | { kind: "task_not_found" };

export type TaskQueryCommandResult =
  | { kind: "ok"; data: TaskQueryResult }
  | { kind: "execution_replaced" }
  | { kind: "target_not_allowed" }
  | {
      kind: "response_too_large";
      requiredBytes: number;
      limitBytes: number;
      maxSeq: number;
      hintRange: [number, number];
    };

export type TaskReadCommandResult =
  | { kind: "ok"; data: TaskReadResult }
  | { kind: "execution_replaced" }
  | { kind: "target_not_allowed" }
  | { kind: "unknown_seq"; missing: number[] }
  | { kind: "too_many_seqs"; limit: number }
  | {
      kind: "response_too_large";
      requiredBytes: number;
      limitBytes: number;
      seqs: number[];
    };

export type TaskSendCommandResult =
  | { kind: "ok"; data: TaskSendResult }
  | { kind: "execution_replaced" }
  | { kind: "task_not_found" }
  | { kind: "target_not_allowed" };

export type TaskUpdateCommandResult =
  | { kind: "ok"; note?: string }
  | { kind: "execution_replaced" }
  | { kind: "task_not_found" }
  | { kind: "external_parent_link_missing" };

export type TaskCreateFailure =
  | { kind: "agent_not_configured"; agentId: string }
  | {
      kind: "agent_start";
      agentId: string;
      reason: string;
      unavailable: boolean;
    }
  | {
      kind: "config";
      reason: "unsupported" | "invalid";
      logicalId: "model" | "thinking";
      agentId: string;
      requestedValue: string;
      supportedValues: readonly string[];
      currentValue: string | null;
    }
  | { kind: "conflict"; message: string }
  | { kind: "deleted"; message: string }
  | { kind: "input"; code: string; clientMessage: string }
  | { kind: "host_not_configured"; host: string }
  | { kind: "remote_config"; logicalId: "model" | "thinking" }
  | { kind: "rejected"; host: string; status: number; reason: string }
  | { kind: "not_sent"; host: string; reason: string }
  | { kind: "unknown"; host: string; reason: string }
  | { kind: "partial_success"; host: string; remoteTaskId: string }
  | { kind: "parent_not_found" }
  | { kind: "execution_replaced" }
  | { kind: "target_not_allowed" }
  | { kind: "task_not_found" };

export type TaskCreateCommandResult =
  { kind: "ok"; result: TaskCreateResult } | TaskCreateFailure;

/**
 * Task operations supplied by Core behind HTTP and MCP entrypoints.
 *
 * Agent operations take the request's immutable `AgentCaller`; `create` accepts
 * any `Caller`. Agent writes re-check that caller's generation at their own
 * submission boundary (immediately before the first side effect), so a
 * rotation that lands while a request is in flight cannot be written through.
 */
export interface TaskOps {
  readonly executionAvailable: boolean;
  list(caller: AgentCaller): Promise<TaskListCommandResult>;
  query(
    caller: AgentCaller,
    input: TaskQueryInput,
  ): Promise<TaskQueryCommandResult>;
  read(
    caller: AgentCaller,
    input: TaskReadInput,
  ): Promise<TaskReadCommandResult>;
  listRestTasks(
    caller: UserCaller,
    input: RestTaskListInput,
  ): Promise<TaskListEntry[]>;
  getStatus(
    caller: UserCaller | HostCaller,
    input: { taskId: string },
  ): GetTaskStatusResult;
  getDetail(
    caller: UserCaller | HostCaller,
    input: { taskId: string; warm: boolean },
  ): GetTaskDetailResult;
  getSnapshot(
    caller: UserCaller,
    input: { taskId: string; warm: boolean },
  ): GetTaskSnapshotResult;
  getEvents(
    caller: UserCaller | HostCaller,
    input: GetTaskEventsInput,
  ): GetTaskEventsResult;
  listPermissions(
    caller: UserCaller,
    taskId: string,
  ): PublicPendingPermission[];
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
  cancelBash(caller: UserCaller, taskId: string): CancelBashResult;
  clear(
    caller: UserCaller,
    taskId: string,
    readInput: () => Promise<ClearBodyReadResult>,
  ): Promise<ClearResult>;
  bootstrap(caller: UserCaller): Promise<BootstrapResult>;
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
  archive(caller: UserCaller, taskId: string): ArchiveResult;
  unarchive(caller: UserCaller, taskId: string): UnarchiveResult;
  delete(
    caller: UserCaller | HostCaller,
    input: { taskId: string; clientOpId: string | null },
  ): Promise<DeleteTaskResult>;
  createFromRest(
    caller: UserCaller | HostCaller,
    input: RestTaskCreateInput,
  ): Promise<RestTaskCreateResult>;
  sendCollaborationMessage(
    caller: UserCaller,
    options: SendCollaborationMessageInput,
  ): SendCollaborationMessageResult;
  cancel(command: TaskCancelCommand): Promise<TaskCancelResult>;
  create(
    caller: Caller,
    input: TaskCreateInput,
  ): Promise<TaskCreateCommandResult>;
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
