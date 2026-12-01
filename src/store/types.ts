import type { CollaborationDeliveryStatus } from "../shared/delivery-status.ts";
import type {
  LinkNoticeData,
  LinkRelationData,
} from "../shared/link-envelope.ts";
import type { WorkflowStatus } from "../shared/workflow-status.ts";

/** Namespace WebAgent reserves for the per-task empty execution slot. */
const EMPTY_EXECUTION_PREFIX = "no-execution:";

/**
 * Session id used for "this task keeps its owner but has no execution yet".
 *
 * `agent_sessions` is keyed by `(agent_key, agent_session_id)`, so a common
 * sentinel would collide across every task rotated by the same agent. Each
 * task, Root included, therefore gets its own token, which keeps
 * `(agent_key, task_id)` the only uniqueness a task relies on.
 */
export function emptyExecutionSlot(taskId: string): string {
  return `${EMPTY_EXECUTION_PREFIX}${taskId}`;
}

/**
 * True when this task's binding holds *its own* empty execution slot.
 *
 * Exact equality, not a prefix test: ACP session ids are an opaque
 * `z.string()`, so `no-execution:anything` may be a perfectly real session id.
 * "No execution" is only a fact about this task's own reserved value.
 */
export function isEmptyExecutionSlot(
  taskId: string,
  agentSessionId: string | null | undefined,
): boolean {
  if (agentSessionId === null || agentSessionId === undefined) return false;
  return agentSessionId === emptyExecutionSlot(taskId);
}

/** External parent metadata captured before delete removes remote_tasks. */
export interface DeletedExternalParent {
  remoteHost: string;
  remoteTaskId: string;
}

export interface RemoteChildEdgeChange {
  readonly kind: "added" | "removed";
  readonly host: string;
  readonly remoteTaskId: string;
  readonly localParentTaskId: string;
}

/** One task removed by a delete (the requested id or a cascaded descendant). */
export interface TaskDelete {
  id: string;
  /** Local parent id captured right before deletion (for SSE scope ancestry). */
  parentId: string | null;
  /** How this task itself was removed: hard (row gone) or soft (tombstoned). */
  mode: "hard" | "soft";
  /** The ACP execution bound at deletion time, for explicit retirement. */
  agentSessionId: string | null;
  /**
   * The agent that owned that execution. Retirement must land in the matching
   * adapter: `(agentId, sessionId)` is the execution identity, so two agents
   * returning the same session id are still two different executions.
   */
  agentId: string | null;
  /** Captured before hard delete removes remote_tasks so purge can route notice. */
  externalParent?: DeletedExternalParent;
}

export type { WorkflowStatus };

/** The system message a successful archive appends to the detached task. */
export interface ArchiveSystemMessage {
  kind: "task_archive";
  title: string;
  body: string;
}

export interface ArchiveTaskResult {
  status: "archived" | "already_archived";
  taskId: string;
  /** The parent the task was detached from; null when it was already a top. */
  parentId: string | null;
  parentPath: string | null;
  /** Present only when this call actually archived the task. */
  message: ArchiveSystemMessage | null;
}

export type UnarchiveConflictReason =
  "original_parent_unavailable" | "title_conflict";

export type UnarchiveTaskResult =
  | {
      status: "unarchived";
      taskId: string;
      parentId: string;
      parentPath: string;
      message: { kind: "task_unarchive"; title: string; body: string };
    }
  | { status: "not_found" }
  | { status: "not_archived" }
  | { status: "conflict"; reason: UnarchiveConflictReason };

export interface TaskRow {
  id: string;
  cwd: string;
  title: string | null;
  workflow_status: WorkflowStatus;
  model: string | null;
  mode: string | null;
  reasoning_effort: string | null;
  source: string;
  /** Epoch milliseconds. */
  created_at: number;
  /** Epoch milliseconds. */
  last_active_at: number;
  /** epoch ms; NULL = live; non-NULL = soft-deleted (kept alive for active shares). */
  deleted_at: number | null;
  /** Optional parent WebAgent task; the reserved Root has NULL. */
  parent_id: string | null;
  /** Agent-generated context handoff waiting for the next real prompt. */
  pending_compact_summary: string | null;
  /** Present on listTasks rows: whether a user-originated input exists. */
  has_user_input?: number;
  /** Present on single-task reads when an external parent relation exists. */
  remote_parent_id?: string | null;
}

export interface AgentSessionRow {
  agent_key: string;
  agent_session_id: string;
  task_id: string | null;
  /** Epoch milliseconds. */
  created_at: number;
}

export interface EventRow {
  id: number;
  task_id: string;
  seq: number;
  type: string;
  data: string; // JSON
  /** Origin marker: 'user' | 'system' | 'agent' | 'msg:<id>'. */
  from_ref: string;
  /** Epoch milliseconds. */
  created_at: number;
}

export interface SubscriptionRow {
  id: number;
  endpoint: string;
  auth: string;
  p256dh: string;
  /** Epoch milliseconds. */
  created_at: number;
}

/** A pending unbound notification -- posted via /api/v1/messages with to="user". */
export interface MessageRow {
  id: string;
  from_ref: string;
  from_label: string | null;
  to_ref: string;
  deliver: string;
  dedup_key: string | null;
  title: string;
  body: string;
  cwd: string | null;
  created_at: number;
}

export interface MessageInput {
  id: string;
  from_ref: string;
  from_label: string | null;
  to_ref: string;
  deliver: string;
  dedup_key: string | null;
  title: string;
  body: string;
  cwd: string | null;
  created_at: number;
}

export class MessageNotFoundError extends Error {
  constructor(messageId: string) {
    super(`Message not found: ${messageId}`);
    this.name = "MessageNotFoundError";
  }
}

export type CollaborationActor = "user" | "agent" | "system";
export type CollaborationProjectionRole = "source" | "target";
/**
 * Whether the message reached the recipient's agent. `delivered` is set when
 * the drain hands it over, not when the recipient's turn ends; `failed` means
 * it could not be handed over. What the recipient does with it is not tracked.
 */
export type { CollaborationDeliveryStatus };

export interface CollaborationMessageRow {
  id: string;
  source_task_id: string;
  direct_target_task_id: string;
  source_actor: CollaborationActor;
  body: string;
  created_at: number;
  has_source_projection?: number;
}

export interface CollaborationProjectionRow {
  message_id: string;
  task_id: string;
  role: CollaborationProjectionRole;
  created_at: number;
}

export interface CollaborationDeliveryRow {
  id: string;
  message_id: string;
  recipient_task_id: string;
  idempotency_key: string;
  status: CollaborationDeliveryStatus;
  queued_at: number;
  delivered_at: number | null;
  failed_at: number | null;
  failure_reason: string | null;
  source_remote_role: LinkRemoteRole | null;
  source_remote_host: string | null;
  source_entry_id: string | null;
  source_label: string | null;
  source_category: "message" | "report" | null;
}

export type LinkRemoteRole = "parent" | "child";
export type OutboxCategory =
  "message" | "report" | "receipt" | "notice" | "relation";
export interface OutboxRow {
  pos: number;
  entry_id: string;
  remote_role: LinkRemoteRole;
  remote_host: string;
  prev: number;
  category: OutboxCategory;
  data_json: string;
  delivery_id: string | null;
  created_at: number;
}

export interface LinkApplyEffects {
  drainTaskIds: string[];
  deliveryStatusIds: string[];
  outboxEntryIds: string[];
  pushCursorPos: number[];
}

export type OutboxInput =
  | { category: "message" | "report"; deliveryId: string; data: unknown }
  | { category: "receipt"; data: unknown }
  | { category: "notice"; data: LinkNoticeData }
  | { category: "relation"; data: LinkRelationData };

export interface LinkInboundAssociation {
  remoteRole: LinkRemoteRole;
  remoteHost: string;
  entryId: string;
  category: "message" | "report";
}

export interface CollaborationDeliveryStatusChange {
  deliveryId: string;
  messageId: string;
  sourceTaskId: string;
  recipientTaskId: string;
  status: CollaborationDeliveryStatus;
  deliveredAt: number | null;
  failureReason: string | null;
  suppressFailureNotice: boolean;
  sourceRemoteRole: LinkRemoteRole | null;
}

export interface SystemDeliveryInput {
  messageId: string;
  deliveryId: string;
  /** Author side; may be a deleted task (for a removal notice). */
  fromTaskId: string;
  /** Live recipient whose turn will read the body. */
  recipientTaskId: string;
  body: string;
  createdAt?: number;
}

export interface CollaborationMessageInput {
  id: string;
  deliveryId: string;
  sourceTaskId: string;
  directTargetTaskId: string;
  sourceActor: CollaborationActor;
  body: string;
  createdAt?: number;
}

/** share-plan §4.1 full row shape. */
export interface ShareRow {
  token: string;
  task_id: string;
  /** epoch ms; NULL = preview (un-activated). */
  shared_at: number | null;
  share_snapshot_seq: number;
  /** NULL = fall back to config.share.ttl_hours; 0 = never expire; >0 = custom hours. */
  ttl_hours: number | null;
  display_name: string | null;
  owner_label: string | null;
  created_at: number;
  last_accessed_at: number | null;
}

/** One pending compact handoff and its source event address. */
export interface PendingCompactSummary {
  summary: string;
  seq: number | null;
  /** Exact value stored in tasks.pending_compact_summary. */
  raw: string;
}

/** Summary projection for GET /api/v1/shares (joins task title). */
export interface ShareSummaryRow {
  token: string;
  task_id: string;
  task_title: string | null;
  shared_at: number | null;
  created_at: number;
  display_name: string | null;
  owner_label: string | null;
  share_snapshot_seq: number;
  ttl_hours: number | null;
  last_accessed_at: number | null;
}

export interface AttachmentRow {
  id: string;
  task_id: string;
  kind: string;
  name: string;
  mime: string;
  size: number;
  realpath: string;
  upload_seq: number;
  width: number | null;
  height: number | null;
  /** Epoch milliseconds. */
  created_at: number;
}

export interface AttachmentInput {
  id: string;
  taskId: string;
  kind: "image" | "file";
  name: string;
  mime: string;
  size: number;
  realpath: string;
  width?: number | null;
  height?: number | null;
}

/**
 * One agent's read-only view of execution identity.
 *
 * `agent_sessions` is keyed by `(agent_key, agent_session_id)`, so a session
 * id only identifies a task together with the agent that owns it. A bridge is
 * injected with a view pinned to its own agent: projecting a task's binding
 * into a session id for that bridge therefore verifies
 * `binding.agentId === agentId` instead of trusting the caller, which is what
 * keeps a request that outlived a `/clear` from reaching another agent's
 * session that happens to share the id.
 */
export interface AgentSessionView {
  readonly agentId: string;
  getTaskId(agentSessionId: string): string | undefined;
  getAgentSessionId(taskId: string): string | undefined;
}
