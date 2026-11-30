import type {
  ConfigOption,
  TaskEventsResponse,
  TaskListEntry,
  TaskSnapshotResponse,
  TaskStatusResponse,
} from "../contracts/index.ts";
import type { TaskWorkflowStatus } from "./tasks.ts";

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
