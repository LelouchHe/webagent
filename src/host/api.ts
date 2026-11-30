import type {
  AgentCaller,
  AgentDetailResponse,
  AgentDirectoryResponse,
  AgentProbeResponse,
  BashBodyReadResult,
  BootstrapResult,
  Caller,
  CancelBashResult,
  ClearBodyReadResult,
  ClearResult,
  CompactBodyReadResult,
  CompactResult,
  GetTaskDetailResult,
  GetTaskEventsInput,
  GetTaskEventsResult,
  GetTaskSnapshotResult,
  GetTaskStatusResult,
  HostCaller,
  HostStatusEntry,
  PermissionResponseBodyReadResult,
  PublicPendingPermission,
  RespondPermissionResult,
  RestTaskListInput,
  SetConfigBodyReadResult,
  SetConfigResult,
  SetTitleBodyReadResult,
  SetTitleResult,
  StartBashResult,
  SubmitPromptOptions,
  TaskCancelOutcome,
  TaskCreateInput,
  TaskCreateResult,
  TaskListEntry,
  TaskListItem,
  TaskQueryInput,
  TaskQueryResult,
  TaskReadInput,
  TaskReadResult,
  TaskSendResult,
  UserCaller,
} from "../api/index.ts";

export interface LocalAgentDirectory {
  list(): AgentDirectoryResponse;
  get(agentId: string): AgentDetailResponse;
  probe(agentId: string): Promise<AgentProbeResponse>;
}

export interface HostStatusReader {
  listHostStatus(): HostStatusEntry[];
}

export type RemoteTaskDeleteAttempt =
  | { kind: "deleted" }
  | { kind: "skipped" }
  | { kind: "rejected"; status: number; reason: string }
  | { kind: "unknown"; reason: string };

export interface TaskCreateTarget {
  agentId?: string;
  host?: string;
}

export interface TaskCreateHostCommand {
  caller: Caller;
  input: TaskCreateInput;
  target: TaskCreateTarget;
  parentId?: string;
  assertCaller: () => void;
  assertRemoteCaller: () => void;
}

export type TaskCreateHostOutcome =
  | {
      kind: "local";
      replayed: boolean;
      result: TaskCreateResult;
    }
  | {
      kind: "remote";
      host: string;
      result: TaskCreateResult;
    };

export type TaskCancelHostCommand =
  | {
      kind: "user";
      taskId: string;
    }
  | {
      kind: "host";
      taskId: string;
    }
  | {
      kind: "agent";
      sourceTaskId: string;
      targetTaskId: string;
      reason: string;
      prepareLocal: () => void;
      prepareRemote: () => { sourceLabel: string };
      beforeSend: () => void;
    };

export interface TaskCancelHostOutcome {
  kind: "local" | "remote";
  taskId: string;
  status: TaskCancelOutcome["status"];
}

export interface LocalTaskRelationFact {
  id: string;
  parentId: string | null;
  title: string | null;
}

export interface TaskHistoryHostCommand<TInput> {
  principal: AgentCaller;
  input: TInput;
  /** Synchronous Core relation-visibility check for local history targets. */
  assertLocalTarget: (
    source: LocalTaskRelationFact | undefined,
    target: LocalTaskRelationFact | undefined,
  ) => void;
}

export interface RemoteSendCandidateFact {
  remoteRole: "child" | "parent";
  remoteHost: string;
  remoteTaskId: string;
  sourceExists: boolean;
  sourceTitle: string | null | undefined;
  targetTitle: string | null;
}

export interface SendLabels {
  sourceLabel: string;
  targetLabel: string;
}

export interface TaskSendHostCommand {
  principal: AgentCaller;
  targetTaskId: string;
  body: string;
  /** Core policy deciding whether an external-parent link matches the target. */
  matchesExternalParent: (remoteTaskId: string) => boolean;
  /** Core policy validating source existence and deriving remote send labels. */
  prepareRemoteSend: (candidate: RemoteSendCandidateFact) => SendLabels;
  /** Core policy validating local relation visibility and deriving labels. */
  prepareLocalSend: (
    source: LocalTaskRelationFact | undefined,
    target: LocalTaskRelationFact | undefined,
  ) => SendLabels;
  /** Synchronous audit + authorization callback invoked inside local's transaction. */
  recordLocalSend: (performed: TaskSendResult) => void;
}

export interface TaskSendHostOutcome {
  kind: "local" | "remote";
  result: TaskSendResult;
}

export interface TaskReportDelivery {
  sourceTaskId: string;
  targetTaskId: string;
  targetIsLocal: boolean;
  sourceLabel: string;
  targetLabel: string;
  body: string;
  /**
   * Synchronous Core audit callback invoked inside the outer update transaction
   * when a local report delivery is enqueued.
   */
  recordLocalReport: (delivered: {
    messageId: string;
    deliveryId: string;
  }) => void;
}

export interface TaskReportDeliveryResult {
  drainLocalTargetTaskId?: string;
}

/**
 * Unified Host port consumed by Core (`src/task-ops.ts`).
 *
 * Core never chooses between local and remote execution: it passes structured
 * commands and synchronous policy/audit callbacks to `TaskHost`, and
 * `src/host/` internally routes between `src/host/local/` and `src/host/remote/`.
 */
export interface TaskHost {
  readonly executionAvailable: boolean;
  list(principal: AgentCaller): Promise<TaskListItem[]>;
  query(
    command: TaskHistoryHostCommand<TaskQueryInput>,
  ): Promise<TaskQueryResult>;
  read(command: TaskHistoryHostCommand<TaskReadInput>): Promise<TaskReadResult>;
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
  create(command: TaskCreateHostCommand): Promise<TaskCreateHostOutcome>;
  cancel(command: TaskCancelHostCommand): Promise<TaskCancelHostOutcome>;
  send(command: TaskSendHostCommand): Promise<TaskSendHostOutcome>;
  deliverReport(report: TaskReportDelivery): TaskReportDeliveryResult;
  /**
   * Present only when remote host connections are configured (`hasConnections()`).
   * Absent when no remote hosts are configured so synchronized delete skips
   * initial remote candidate enumeration / busy preflight while still running
   * the in-lock `new_remote_child` guard.
   */
  deleteRemote?: (
    host: string,
    taskId: string,
    beforeSend?: () => boolean | void,
  ) => Promise<RemoteTaskDeleteAttempt>;
}
