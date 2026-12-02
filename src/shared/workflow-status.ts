import {
  WorkflowStatusValues,
  type WorkflowStatus,
} from "../contracts/index.ts";

export const WORKFLOW_STATUSES = WorkflowStatusValues;

export type { WorkflowStatus };

export const TASK_UPDATE_STATUSES = ["waiting", "blocked", "done"] as const;

export type TaskUpdateStatus = (typeof TASK_UPDATE_STATUSES)[number];

export function isWorkflowStatus(value: unknown): value is WorkflowStatus {
  return (
    typeof value === "string" &&
    (WORKFLOW_STATUSES as readonly string[]).includes(value)
  );
}
