import {
  TaskUpdateStatusValues,
  WorkflowStatusValues,
  type TaskUpdateStatus,
  type WorkflowStatus,
} from "../contracts/index.ts";

export const WORKFLOW_STATUSES = WorkflowStatusValues;

export type { WorkflowStatus };

export const TASK_UPDATE_STATUSES = TaskUpdateStatusValues;

export type { TaskUpdateStatus };

export function isWorkflowStatus(value: unknown): value is WorkflowStatus {
  return (
    typeof value === "string" &&
    (WORKFLOW_STATUSES as readonly string[]).includes(value)
  );
}
