import type {
  AgentCommandSnapshot,
  ConfigOption,
  PublicPendingPermission,
  TaskEventsResponse,
  TaskListEntry,
  TaskSnapshotResponse,
  TaskStatusResponse,
} from "../contracts/index.ts";
import type { TaskWorkflowStatus } from "./tasks.ts";

export type { PublicPendingPermission };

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
