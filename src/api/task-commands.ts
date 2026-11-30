import type {
  AgentCommandSnapshot,
  ConfigOption,
  PromptAttachmentRef,
  PromptRequest,
  PublicPendingPermission,
  TaskEventsResponse,
  TaskListEntry,
  TaskSnapshotResponse,
  TaskStatusResponse,
} from "../contracts/index.ts";
import type { TaskWorkflowStatus } from "./tasks.ts";

export type { PromptAttachmentRef, PublicPendingPermission };

// --- Prompt ---

export type PromptBodyInput = PromptRequest;

export type PromptBodyReadResult =
  | { kind: "ok"; body: PromptBodyInput }
  | { kind: "invalid_json" }
  | { kind: "invalid_input"; message: string }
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

// --- Config ---

export type SetConfigBodyReadResult =
  | { kind: "ok"; value?: string | boolean }
  | { kind: "invalid_json" }
  | { kind: "invalid_input"; message: string };

export type SetConfigResult =
  | { kind: "ok"; configOptions: ConfigOption[] }
  | { kind: "not_found" }
  | { kind: "manager_unavailable" }
  | { kind: "agent_unavailable"; message: string }
  | { kind: "invalid_input"; message: string }
  | { kind: "execution_replaced" }
  | { kind: "resume_failed"; message: string }
  | { kind: "failed"; message: string };

// --- Compact ---

export type CompactBodyReadResult =
  | { kind: "ok"; prompt?: string }
  | { kind: "invalid_json" }
  | { kind: "invalid_input"; message: string };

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

// --- Permissions ---

export type PermissionResponseBodyReadResult =
  | { kind: "ok"; optionId?: string; denied?: boolean }
  | { kind: "invalid_json" }
  | { kind: "invalid_input"; message: string };

export type RespondPermissionResult =
  | { kind: "ok" }
  | { kind: "not_found" }
  | { kind: "task_mismatch" }
  | { kind: "agent_not_ready" }
  | { kind: "invalid_input"; message: string }
  | { kind: "execution_replaced" };

// --- Bash ---

export type BashBodyReadResult =
  | { kind: "ok"; command?: string }
  | { kind: "invalid_json" }
  | { kind: "invalid_input"; message: string };

export type StartBashResult =
  | { kind: "accepted" }
  | { kind: "not_found" }
  | { kind: "manager_unavailable" }
  | { kind: "already_running" }
  | { kind: "invalid_input"; message: string };

export type CancelBashResult = { kind: "ok" } | { kind: "not_found" };

// --- Title ---

export type SetTitleBodyReadResult =
  | { kind: "ok"; value?: string }
  | { kind: "invalid_json" }
  | { kind: "invalid_input"; message: string };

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

// --- Clear ---

export type ClearBodyReadResult =
  | { kind: "ok"; cwd?: string; agentId?: string }
  | { kind: "invalid_json" }
  | { kind: "invalid_input"; message: string };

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

// --- REST Reads ---

export interface RestTaskListInput {
  source?: string;
  agentId?: string;
  archived: boolean;
}

export type TaskStatusResult = TaskStatusResponse;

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
  | { kind: "ok"; data: TaskSnapshotResponse }
  | { kind: "not_found" }
  | { kind: "manager_unavailable" };

export interface GetTaskEventsInput {
  taskId: string;
  excludeThinking: boolean;
  afterSeq?: number;
  beforeSeq?: number;
  upToSeq?: number;
  text?: string;
  limit?: number;
}

export type GetTaskEventsResult =
  { kind: "ok"; data: TaskEventsResponse } | { kind: "not_found" };

export type { TaskListEntry };
