import type {
  AgentCaller,
  AgentDetailResponse,
  AgentDirectoryResponse,
  AgentProbeResponse,
  ArchiveResult,
  BashBodyReadResult,
  BootstrapResult,
  Caller,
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
  HostStatusEntry,
  PermissionResponseBodyReadResult,
  PublicPendingPermission,
  RespondPermissionResult,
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
  TaskCreateInput,
  TaskCreateResult,
  TaskListEntry,
  TaskListItem,
  TaskQueryInput,
  TaskQueryResult,
  TaskReadInput,
  TaskReadResult,
  TaskSendResult,
  TaskUpdateStatus,
  UnarchiveResult,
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

/**
 * Neutral Host port for agent directory operations consumed by Core
 * (`src/commands/directory.ts`).
 *
 * Core never chooses between local and remote execution: `src/host/directory.ts`
 * enforces agent caller generation authority and routes local vs remote.
 */
export interface DirectoryHost {
  listAgents(
    principal: AgentCaller,
    host?: string,
  ): Promise<AgentDirectoryResponse>;
  getAgent(
    principal: AgentCaller,
    agentId: string,
    host?: string,
  ): Promise<AgentDetailResponse>;
  probeAgent(
    principal: AgentCaller,
    agentId: string,
    host?: string,
  ): Promise<AgentProbeResponse>;
  listHosts(principal: AgentCaller): Promise<HostStatusEntry[]>;
}

export type RemoteTaskDeleteAttempt =
  | { kind: "deleted" }
  | { kind: "skipped" }
  | { kind: "rejected"; status: number; reason: string }
  | { kind: "unknown"; reason: string };

export interface TaskCreateTarget {
  agentId?: string;
  host?: string | null;
}

export interface TaskCreateHostCommand {
  caller: Caller;
  input: TaskCreateInput;
  target: TaskCreateTarget;
}

export type TaskCancelHostCommand =
  | {
      kind: "user";
      taskId: string;
      /** Who asked, when a peer forwards an agent's cancel; used only for audit. */
      actor?: HostCancelActorInput;
    }
  | {
      kind: "agent";
      principal: AgentCaller;
      targetTaskId: string;
      reason: string;
      formatRemoteSourceLabel: (
        sourceTitle: string | null,
        sourceTaskId: string,
      ) => string;
    };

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
}

export interface TaskUpdateHostCommand {
  principal: AgentCaller;
  status: TaskUpdateStatus;
  body: string;
}

/**
 * Unified Host port consumed by Core (`src/commands/`).
 *
 * Core never chooses between local and remote execution: it passes structured
 * commands and pure policy callbacks to `TaskHost`, and `src/host/` internally
 * routes between `src/host/local/` and `src/host/remote/`.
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
    caller: UserCaller,
    input: { taskId: string },
  ): Promise<GetTaskStatusResult>;
  getDetail(
    caller: UserCaller,
    input: { taskId: string; warm: boolean },
  ): Promise<GetTaskDetailResult>;
  getSnapshot(
    caller: UserCaller,
    input: { taskId: string; warm: boolean },
  ): Promise<GetTaskSnapshotResult>;
  getEvents(
    caller: UserCaller,
    input: GetTaskEventsInput,
  ): Promise<GetTaskEventsResult>;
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
  archive(caller: UserCaller, taskId: string): Promise<ArchiveResult>;
  unarchive(caller: UserCaller, taskId: string): Promise<UnarchiveResult>;
  delete(
    caller: UserCaller,
    input: { taskId: string; clientOpId: string | null },
  ): Promise<DeleteTaskResult>;
  sendCollaborationMessage(
    caller: UserCaller,
    options: SendCollaborationMessageInput,
  ): Promise<SendCollaborationMessageResult>;
  create(command: TaskCreateHostCommand): Promise<TaskCreateResult>;
  cancel(command: TaskCancelHostCommand): Promise<TaskCancelResult>;
  send(command: TaskSendHostCommand): Promise<TaskSendResult>;
  update(command: TaskUpdateHostCommand): { note?: string };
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
