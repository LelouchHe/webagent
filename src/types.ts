import type * as acp from "@agentclientprotocol/sdk";
import { z } from "zod";
import {
  InboxMessageIngressSchema,
  type AgentCommand,
  type AgentCommandSnapshot,
  type AgentImageAttachment,
  type CollaborationDeliveryStatus,
  type ConfigBooleanOption,
  type ConfigOption,
  type ConfigSelectOption,
  type ConfigValue,
  type ContextUsage,
  type ExternalParentTaskSummary,
  type InboxMessageIngress,
  type LocalTaskDetailChild,
  type MarkdownImageReference,
  type PlanEntry,
  type RemoteChildTaskSummary,
  type RemoteTaskDetailChild,
  type SharedEvent,
  type StoredEvent,
  type TaskDetail,
  type TaskDetailChild,
  type TaskListEntry,
  type TaskSummary,
} from "./contracts/index.ts";
import type { TaskUpdateStatus } from "./shared/workflow-status.ts";

export type {
  AgentCommand,
  AgentCommandSnapshot,
  AgentImageAttachment,
  ConfigBooleanOption,
  ConfigOption,
  ConfigSelectOption,
  ConfigValue,
  ContextUsage,
  ExternalParentTaskSummary,
  LocalTaskDetailChild,
  MarkdownImageReference,
  PlanEntry,
  RemoteChildTaskSummary,
  RemoteTaskDetailChild,
  SharedEvent,
  StoredEvent,
  TaskDetail,
  TaskDetailChild,
  TaskListEntry,
  TaskSummary,
};

/**
 * An ACP image block as the agent sent it: base64, exactly as received.
 *
 * This shape exists only on the hop from the transport to the event handler.
 * The handler stores the bytes as an ordinary attachment and replaces the block
 * with `AgentImageAttachment`, so neither the database nor the client ever sees
 * base64.
 */
export interface AgentImageBlock {
  mimeType: string;
  /** Base64-encoded image bytes. */
  data: string;
}

// --- Shared interfaces used by both frontend and backend ---

/** Debug log entry produced by the frontend Logger or a future server log SSE bridge. */
export interface LogRecord {
  ts: number; // epoch ms
  level: "debug" | "info" | "warn" | "error";
  source: "client" | "server"; // v1 always 'client' (server-side bridge is future work)
  scope?: string; // e.g. "push" or "task.event"
  msg: string;
  args: string[]; // fields after safeStringify (cycle-safe, capped)
  taskId?: string;
}

/** Logger interface shared by frontend (and a future backend implementation). */
export interface Logger {
  debug(msg: string, fields?: Record<string, unknown>): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
  scope(name: string): Logger;
}

/** rawInput payload attached to tool_call events. */
export type RawInput =
  | string
  | {
      path?: string;
      command?: string;
      code?: string;
      old_str?: string | null;
      new_str?: string | null;
      file_text?: string | null;
    };

/**
 * Pending permission request tracked in memory.
 *
 * `execution` is the internal provenance of the request: the agent whose event
 * produced it and the lease the event was stamped with. An approval is only
 * valid while both still name the task's current execution, so a request that
 * arrives after a rotation is refused instead of being written to the
 * replacement. It is never exposed in API responses.
 */
export interface PendingPermission {
  requestId: string;
  taskId: string;
  title: string;
  options: Array<{ optionId: string; label: string; kind?: string }>;
  execution?: PendingPermissionExecution;
}

export interface PendingPermissionExecution {
  agentId: string;
  lease: { taskId: string; generation: number };
}

// --- Agent events (server → client) ---

export type AgentEvent =
  | {
      type: "connected";
      /** The agent whose process connected; scopes the event to its tasks. */
      agentId: string;
      agent: { name: string; version: string };
      configOptions: ConfigOption[];
      cancelTimeout?: number;
      recentPathsLimit?: number;
      debugLevel?: string;
    }
  | {
      type: "task_created";
      taskId: string;
      /** The agent that now executes this task, once it has a binding. */
      agentId?: string | null;
      /** Parent link and the parent's binding, when the server knows them. */
      parentId?: string | null;
      parentAgentId?: string | null;
      cwd?: string;
      cwdDisplay?: string;
      title?: string | null;
      configOptions: ConfigOption[];
      agentCommands?: AgentCommandSnapshot;
      clientOpId?: string;
    }
  | {
      type: "config_option_update";
      taskId: string;
      configOptions: ConfigOption[];
    }
  | {
      type: "available_commands_update";
      taskId: string;
      commands: AgentCommand[];
      epoch?: string;
      revision?: number;
    }
  | {
      type: "message_chunk";
      taskId: string;
      text: string;
      epoch?: string;
      segmentId?: number;
      offset?: number;
      endOffset?: number;
    }
  | {
      /**
       * An image the agent returned with its message. `block` carries the raw
       * base64 only from the transport to the event handler; it is never
       * persisted and never broadcast, because the handler stores the bytes as
       * an attachment and sends/stores `attachment` instead.
       */
      type: "agent_image";
      taskId: string;
      block?: AgentImageBlock;
      attachment?: AgentImageAttachment;
    }
  | {
      type: "thought_chunk";
      taskId: string;
      text: string;
      epoch?: string;
      segmentId?: number;
      offset?: number;
      endOffset?: number;
    }
  | {
      type: "tool_call_raw_output";
      taskId: string;
      id: string;
      rawOutput: unknown;
    }
  | {
      type: "tool_call";
      taskId: string;
      id: string;
      title: string;
      kind: string;
      rawInput?: RawInput;
    }
  | {
      type: "tool_call_update";
      taskId: string;
      id: string;
      status: string;
      content?: ToolContentItem[];
      title?: string;
      kind?: string;
      rawInput?: RawInput;
      rawOutput?: unknown;
      locations?: { path: string; line?: number | null }[];
      recoveredCopilotImage?: MarkdownImageReference;
    }
  | { type: "plan"; taskId: string; entries: PlanEntry[] }
  | ({ type: "usage_update"; taskId: string } & ContextUsage)
  | {
      type: "permission_request";
      requestId: string;
      taskId: string;
      title: string;
      toolCallId?: string | null;
      options: acp.PermissionOption[];
      // Forwarded from ACP toolCall for the auto-approve interceptor (F4
      // schema gate). All optional — older Copilot builds may not include
      // them.
      toolKind?: string;
      toolName?: string;
      locations?: { path: string; line?: number | null }[];
      rawInput?: Record<string, unknown>;
    }
  | {
      type: "prompt_done";
      taskId: string;
      stopReason: string;
      /** Turn this completion belongs to. Absent on events stored before
       *  turn identity existed; consumers must treat that as "unknown". */
      promptId?: string;
    }
  | {
      type: "task_deleted";
      taskId: string;
      /** Agent that carried the removed task's execution, when it had one. */
      agentId?: string | null;
      /** Parent of the requested task, when the server can provide it. */
      parentId?: string | null;
      /** The Root that replaced this one, when an exit deleted the Root. */
      replacedBy?: string;
      /** Correlates the initiating HTTP action with its SSE echo. */
      clientOpId?: string;
    }
  | { type: "task_title_updated"; taskId: string; title: string }
  | { type: "task_expired"; taskId: string }
  | {
      type: "error";
      message: string;
      taskId?: string;
      /** Turn this failure ends, when it came from a prompt. */
      promptId?: string;
      /**
       * The prompt never reached the agent (a request-level rejection). It is
       * not a completed turn, so the turn-end check must not run for it.
       */
      requestLevel?: boolean;
    }
  // Events generated by the server (not the ACP agent)
  | {
      type: "task_update";
      taskId: string;
      status: TaskUpdateStatus;
      body: string;
      reason: "settled" | "fallback" | "waiting";
      sourceTaskId: string;
      targetTaskId: string | null;
    }
  | {
      type: "collaboration_prompt";
      taskId: string;
      messageIds: string[];
    }
  | {
      type: "user_message";
      taskId: string;
      text: string;
      /** Request operation ID, generated by the server when the client omits it. */
      clientOpId?: string;
      attachments?: Array<{
        kind: "image" | "file";
        attachmentId: string;
        displayName: string;
        mimeType: string;
        // Owner-side base URL `/api/v1/tasks/<sid>/attachments/<file>`.
        // Server-emitted only — clients posting /prompt must NOT include
        // this field; routes.ts strict-rejects uri/data/path on ingress.
        // reSignAttachmentUrlsInJson at egress appends ?sig=&exp= so the
        // browser can fetch with a fresh 1h signature.
        path?: string;
        // Server-derived image dimensions, used by the frontend to reserve
        // thumbnail layout before the image bytes finish loading.
        width?: number;
        height?: number;
      }>;
    }
  | {
      type: "system_message";
      taskId: string;
      kind: string;
      title: string;
      body?: string;
      messageId?: string;
      sourceTaskId?: string;
      targetTaskId?: string;
      role?: "source" | "target";
      /**
       * Delivery state of a collaboration message, attached at render/egress
       * for the sender's own projection. Never persisted in the event.
       */
      deliveryStatus?: CollaborationDeliveryStatus;
      deliveredAt?: string;
      deliveryFailureReason?: string;
      /**
       * Raw (unquoted) task titles the rendered row names. They travel with the
       * event so a client can anchor a reference in `title` by task id instead
       * of guessing its span from the text; the `title` stays the only
       * canonical prose.
       */
      taskTitle?: string;
      sourceLabel?: string;
      targetLabel?: string;
    }
  | {
      /**
       * Lightweight live refresh of one sender-side delivery mark. Broadcast
       * only; never persisted. A reload reads the delivery row instead.
       */
      type: "collaboration_delivery";
      taskId: string;
      messageId: string;
      status: CollaborationDeliveryStatus;
      deliveredAt?: string;
      failureReason?: string;
    }
  | {
      type: "permission_response";
      taskId?: string;
      requestId: string;
      optionName: string;
      denied: boolean;
    }
  | { type: "config_set"; configId: string; value: ConfigValue }
  | { type: "bash_command"; taskId: string; command: string }
  | { type: "bash_output"; taskId: string; text: string; stream: string }
  | {
      type: "bash_done";
      taskId: string;
      code: number | null;
      signal: string | null;
      error?: string;
    }
  /**
   * A background warm-up finished for a task whose read already returned.
   * Carries what the restored execution reported so a cold client fills in
   * without re-fetching. Server-originated, not an execution event.
   */
  | {
      type: "task_runtime_warmed";
      taskId: string;
      agentId: string;
      configOptions: ConfigOption[];
      agentCommands: AgentCommandSnapshot;
    }
  // Server lifecycle events (no taskId); agentId scopes them to one agent.
  | { type: "agent_reloading"; agentId: string }
  | { type: "agent_reloading_failed"; error: string; agentId: string }
  | { type: "agent_disconnected"; agentId: string }
  // Per-task runtime state delta (broadcast to subscribed SSE clients)
  | {
      type: "state_patch";
      taskId: string;
      seq: number;
      patch: import("./task-state.ts").StatePatch;
    }
  // Inbox messages (Stage B primitive)
  | {
      type: "message";
      taskId: string;
      message_id: string;
      from_ref: string;
      from_label: string | null;
      title: string;
      body: string;
      cwd: string | null;
    }
  | { type: "message_created"; messageId: string }
  | { type: "message_consumed"; messageId: string; taskId: string }
  | { type: "message_acked"; messageId: string }
  | { type: "inbox_count_changed"; pendingCount: number }
  // Persisted assistant content; compact summaries may also be sent live.
  | {
      type: "assistant_message";
      taskId?: string;
      text: string;
      /** Present on live server-generated assistant messages. */
      seq?: number;
    }
  // Replay-only events (stored in DB, not sent live)
  | { type: "thinking"; taskId?: string; text: string }
  | {
      type: "bash_result";
      taskId?: string;
      output: string;
      code: number | null;
      signal: string | null;
    };

// --- Event interpreter types (used by public/js/event-interpreter.ts) ---

export interface ToolCallView {
  icon: string;
  title: string;
  detail?: string;
  detailPrefix?: string;
  code?: string;
  showDiff: boolean;
}

export interface StatusIconResult {
  icon: string;
  className: string;
}

export interface PermissionClassification {
  cssClass: "allow" | "deny";
  apiAction: "resolve" | "deny";
}

export interface DiffLine {
  kind: "file" | "hunk" | "add" | "del" | "context";
  text: string;
}

export interface PlanEntryView {
  status: string;
  symbol: string;
  content: string;
}

export interface PlanStatusCountView {
  status: string;
  symbol: string;
  label: string;
  count: number;
}

/** The inner block of an ACP `{ type: "content", content: … }` tool item. */
export interface ToolContentPart {
  type?: string;
  text?: string;
  /** Inline image block, before the server stores it. */
  mimeType?: string;
  data?: string;
  /** Stored image reference, after the server replaced the block. */
  attachment?: unknown;
}

/** Content item from ACP tool_call_update events. */
export interface ToolContentItem {
  type?: string;
  terminalId?: string;
  content?: ToolContentPart | ToolContentPart[];
  path?: string;
  oldText?: string | null;
  newText?: string;
  /** Inline image block (`type: "image"`), before the server stores it. */
  mimeType?: string;
  data?: string;
  /** Stored image reference (`type: "image"`), after storage. */
  attachment?: unknown;
}

export interface NormalizedEventsResponse {
  events: StoredEvent[];
  streaming: { thinking: boolean; assistant: boolean };
  imageReferences?: MarkdownImageReference[];
  total?: number;
  hasMore?: boolean;
}

// --- Inbox message ingress (Stage B primitive) ---

export const MessageIngressSchema = InboxMessageIngressSchema;

export type MessageIngressInput = InboxMessageIngress;

export const MessageEventDataSchema = z.object({
  message_id: z.string().min(1),
  from_ref: z.string().min(1),
  from_label: z.string().nullish(),
  title: z.string(),
  body: z.string(),
  cwd: z.string().nullish(),
});

export type MessageEventData = z.infer<typeof MessageEventDataSchema>;

/**
 * Execution events that address a task. These are exactly the events whose
 * downstream handling writes task state (transcript rows, runtime patches,
 * broadcasts, activity timers), so each one must carry the lease of the
 * execution that produced it.
 *
 * Deliberately excluded: `connected`, `agent_reloading`,
 * `agent_reloading_failed`, and `agent_disconnected`, which describe the agent
 * process rather than a task, plus an `error` without a `taskId`.
 */
export const TASK_EXECUTION_EVENT_TYPES: ReadonlySet<AgentEvent["type"]> =
  new Set([
    "task_created",
    "config_option_update",
    "available_commands_update",
    "message_chunk",
    "thought_chunk",
    "tool_call",
    "tool_call_update",
    "plan",
    "usage_update",
    "permission_request",
    "prompt_done",
    "error",
  ]);

/**
 * True when this event addresses a task and therefore needs an execution lease
 * before it may be handled. An `error` with no task id is an agent-level
 * failure notice and addresses nothing.
 */
export function isTaskExecutionEvent(
  event: AgentEvent,
): event is AgentEvent & { taskId: string } {
  if (!TASK_EXECUTION_EVENT_TYPES.has(event.type)) return false;
  return "taskId" in event && typeof event.taskId === "string";
}

// --- Utility ---

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}
