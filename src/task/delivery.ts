import { randomUUID } from "node:crypto";
import type { AgentEnvironment } from "../agent-registry.ts";
import {
  RUNTIME_MESSAGE_KINDS,
  buildCollaborationSystemMessage,
  isRuntimeMessageKind,
  type RuntimeMessageKind,
} from "../collaboration-message.ts";
import type { ExecutionLease } from "../execution-authority.ts";
import { log } from "../log.ts";
import {
  ObligationController,
  type ObligationNotice,
  type TimerHandle,
} from "../obligation-controller.ts";
import { formatFieldBlock } from "../shared/field-block.ts";
import { isoFromMillis } from "../shared/time.ts";
import type { TaskUpdateStatus } from "../shared/workflow-status.ts";
import type {
  CollaborationDeliveryStatusChange,
  CollaborationMessageRow,
  Store,
} from "../store/index.ts";
import { shouldArm } from "../task-collaboration.ts";
import type { TaskStateManager } from "../task-state.ts";
import { errorMessage, type AgentEvent } from "../types.ts";
import {
  turnOriginForDeliveryBatch,
  type DeliveryBridge,
  type ObligationHost,
  type RecoveryOrigin,
  type SessionBridge,
  type TaskExecution,
  type TurnOrigin,
} from "./types.ts";

const slog = log.scope("task");

/** Bound for the persisted audit copy of a drained collaboration prompt. */
const MAX_COLLABORATION_PROMPT_AUDIT = 16 * 1024;

/**
 * Closing accounting prompt for a directed obligation. The target needs no
 * token: the record for it is unambiguous, so the prompt only asks for the
 * typed account and restates the closing-only contract.
 */
function handoffReminderText(): string {
  return [
    "## Task Handoff Required",
    "",
    "This is a runtime-injected closing turn: report what this turn established",
    "and end it.",
    "",
    "Do not begin new work as part of this closing turn.",
    "",
    "Report what this turn established, then call exactly one of:",
    "- `task_update(done, ...)` with the completion report.",
    "- `task_update(blocked, ...)` and explain what is missing.",
    "- `task_update(waiting, ...)` only when a Task you dispatched or your own",
    "  background work will wake you; waiting on a person or an external event",
    "  is `blocked`.",
    "",
    "If the user cancelled this turn, say so plainly in that report instead of",
    "resuming the cancelled work. Do not start new work, and do not end this turn",
    "with a prose answer only.",
  ].join("\n");
}

/** Build the process-local obligation controller for one task runtime. */
export function createObligationController(
  host: ObligationHost,
  options: { silenceMs?: number } = {},
): ObligationController {
  return new ObligationController({
    now: () => Date.now(),
    ...(options.silenceMs === undefined
      ? {}
      : { silenceMs: options.silenceMs }),
    setTimer: (fn, ms) => {
      const handle = setTimeout(fn, ms);
      // The watchdog must never hold the process open; a missing notice is
      // recoverable and the next turn boundary is authoritative anyway.
      handle.unref();
      return handle;
    },
    clearTimer: (handle: TimerHandle) => {
      clearTimeout(handle);
    },
    submitReminder: (sourceTaskId, targetTaskId) => {
      host.submitObligationReminder(sourceTaskId, targetTaskId);
    },
    emitNotice: (notice) => {
      host.emitObligationNotice(notice);
    },
    log: (event, fields) => {
      slog.debug(event, fields);
    },
  });
}

export interface TaskDeliveryDeps {
  store: Store;
  state: TaskStateManager;
  agents: AgentEnvironment;
  obligations: ObligationController;
  drainingCollaborationTasks: Set<string>;
  rotatingTasks: Set<string>;
  pendingWorkRecoveries: Set<string>;
  collaborationSourceLabels: Map<string, string>;
  lastAgentActivityAt: Map<string, number>;
  attachExecutionBridge<T extends SessionBridge>(bridge: T): string;
  bridgeAgentId(bridge: SessionBridge): string;
  resolveTaskExecution(taskId: string): Promise<TaskExecution>;
  ensureResumed(bridge: SessionBridge, taskId: string): Promise<void>;
  drainCollaborationDeliveries(
    taskId: string,
    providedBridge?: DeliveryBridge | null,
  ): Promise<boolean>;
  getGateBusyKind(taskId: string): "agent" | "bash" | null;
  reservePromptSubmission(
    taskId: string,
    opts?: { allowRestoring?: boolean; allowBash?: boolean },
  ): number | null;
  ownsPromptReservation(taskId: string, submissionId: number): boolean;
  releasePromptSubmission(
    taskId: string,
    submissionId: number,
    sync?: boolean,
  ): void;
  beginAgentTurn(
    taskId: string,
    opts: { origin: TurnOrigin; submissionId?: number },
  ): void;
  endTurn(
    taskId: string,
    opts?: {
      promptId?: string;
      recoveryOrigin?: RecoveryOrigin;
      sync?: boolean;
    },
  ): boolean;
  isCurrentPrompt(taskId: string, promptId: string | undefined): boolean;
  syncBusy(
    taskId: string,
    promptId?: string | null,
    recoveryOrigin?: RecoveryOrigin,
  ): void;
  currentLease(taskId: string): ExecutionLease | null;
  leaseCurrent(lease: ExecutionLease | null): boolean;
  emitObligationNotice(notice: ObligationNotice): void;
}

export class TaskDeliveryController {
  private readonly deps: TaskDeliveryDeps;
  /** Live-only delivery status refresh for a sender's message mark. */
  private deliveryStatusBroadcast:
    | ((event: Extract<AgentEvent, { type: "collaboration_delivery" }>) => void)
    | null = null;
  private remoteChildWakeSource: ((taskId: string) => boolean) | null = null;

  constructor(deps: TaskDeliveryDeps) {
    this.deps = deps;
  }

  handleDeliveryStatusChanged(change: CollaborationDeliveryStatusChange): void {
    if (change.status === "failed" && !change.suppressFailureNotice) {
      this.onDeliveryFailed(change);
    }
    this.deliveryStatusBroadcast?.({
      type: "collaboration_delivery",
      taskId: change.sourceTaskId,
      messageId: change.messageId,
      status: change.status,
      ...(change.deliveredAt === null
        ? {}
        : { deliveredAt: isoFromMillis(change.deliveredAt) }),
      ...(change.failureReason === null
        ? {}
        : { failureReason: change.failureReason }),
    });
  }

  /**
   * The arming policy, applied when a batch is handed to its recipient: an
   * agent-authored direct parent→child dispatch opens the account only once
   * the target actually has it. A user send, a child message, and a runtime
   * notice never open one.
   */
  armDelivered(
    recipientTaskId: string,
    messages: readonly CollaborationMessageRow[],
  ): void {
    const target = this.deps.store.getTaskIncludingDeleted(recipientTaskId);
    if (!target) return;
    // The external parent comes from the target's own `parent` link, never
    // from the message: a remote child's report reaches its hub parent with
    // the same agent/no-source-projection shape as an external dispatch.
    let externalParentTaskId: string | undefined | null = null;
    for (const message of messages) {
      if (
        externalParentTaskId === null &&
        message.source_actor === "agent" &&
        !message.has_source_projection
      ) {
        externalParentTaskId =
          this.deps.store.getExternalParentId(recipientTaskId) ?? undefined;
      }
      const external = externalParentTaskId === message.source_task_id;
      if (
        !shouldArm(
          message,
          target,
          external ? message.source_task_id : undefined,
        )
      ) {
        continue;
      }
      this.deps.obligations.arm(
        message.source_task_id,
        recipientTaskId,
        external ? "external" : "local",
      );
    }
  }

  /**
   * The transport a delivery writes through, resolved on the **target** side
   * at scheduling time. A caller-supplied bridge is only used when it really
   * is the target's binding agent; otherwise the target's own execution is
   * resolved (and started when needed).
   */
  private deliveryTransport(
    taskId: string,
    provided?: DeliveryBridge | null,
  ): DeliveryBridge | null {
    const binding = this.deps.store.getBindingAgent(taskId);
    if (
      provided &&
      (!binding || binding === this.deps.bridgeAgentId(provided))
    ) {
      this.deps.attachExecutionBridge(provided);
      return provided;
    }
    if (!binding) return null;
    // Fast path: an already-started execution needs no await, so a delivery
    // queued by an in-flight turn keeps its original scheduling.
    const existing = this.deps.agents.existing(binding)?.bridge;
    return (existing as DeliveryBridge | null | undefined) ?? null;
  }

  /**
   * The transport a delivery writes through, starting the target's agent when
   * it is configured but has no process yet.
   */
  private async resolveDeliveryTransport(
    taskId: string,
    provided?: DeliveryBridge | null,
  ): Promise<DeliveryBridge | null> {
    const synchronous = this.deliveryTransport(taskId, provided);
    if (synchronous) return synchronous;
    try {
      return (await this.deps.resolveTaskExecution(taskId)).bridge;
    } catch {
      return null;
    }
  }

  /**
   * Schedule the one generic delivery-drain implementation after an
   * event-handler finish. `syncBusy()` normally schedules this at the
   * busy→idle edge; the explicit event-handler call supplies the bridge when
   * that edge had no registered bridge. Pending-task deduplication makes the
   * two entry points one bounded drain, not two prompts.
   *
   * Closing reminders are owned by ObligationController and scheduled by
   * `onTargetTurnEnded`; this helper never submits one. A queued delivery
   * claims the replacement turn and the controller defers its reminder until
   * the target is idle again.
   */
  recoverUnfinishedWork(
    bridge: DeliveryBridge,
    taskId: string,
    origin: RecoveryOrigin,
  ): void {
    this.deps.attachExecutionBridge(bridge);
    if (this.deps.getGateBusyKind(taskId) === "agent") return;
    if (!this.deps.store.getTask(taskId)) return;
    if (this.deps.store.countQueuedDeliveries(taskId) === 0) {
      slog.debug("collaboration drain skipped", {
        taskId: taskId.slice(0, 8),
        origin,
        reason: "no_delivery",
      });
      return;
    }
    this.scheduleUnfinishedWorkRecovery(taskId, origin);
  }

  scheduleUnfinishedWorkRecovery(taskId: string, origin: RecoveryOrigin): void {
    if (this.deps.pendingWorkRecoveries.has(taskId)) return;
    if (
      !this.deps.store.getTask(taskId) ||
      this.deps.rotatingTasks.has(taskId)
    ) {
      return;
    }
    if (this.deps.store.countQueuedDeliveries(taskId) === 0) return;

    this.deps.pendingWorkRecoveries.add(taskId);
    void Promise.resolve()
      .then(() => this.runUnfinishedWorkRecovery(taskId, origin))
      .catch((error: unknown) => {
        slog.warn("unfinished work recovery failed", {
          taskId: taskId.slice(0, 8),
          origin,
          error,
        });
      })
      .finally(() => {
        this.deps.pendingWorkRecoveries.delete(taskId);
      });
  }

  private async runUnfinishedWorkRecovery(
    taskId: string,
    origin: string,
  ): Promise<void> {
    if (
      !this.deps.store.getTask(taskId) ||
      this.deps.rotatingTasks.has(taskId)
    ) {
      return;
    }
    const drained = await this.deps.drainCollaborationDeliveries(taskId);
    slog.debug("unfinished work recovery", {
      taskId: taskId.slice(0, 8),
      origin,
      deliveryClaimed: drained,
    });
  }

  /** A prompt was actually submitted for this turn; start the silence clock. */
  notePromptSubmitted(taskId: string): void {
    this.deps.obligations.beginTurn(taskId);
  }

  /** A current target turn ended; the controller runs its turn-end check. */
  onTargetTurnEnded(taskId: string, opts?: { cancelled?: boolean }): void {
    this.deps.obligations.onTargetTurnEnded(taskId, opts?.cancelled === true);
  }

  /** Qualifying agent-runtime activity for the watchdog and telemetry. */
  noteAgentActivity(taskId: string): void {
    this.deps.lastAgentActivityAt.set(taskId, Date.now());
    this.deps.obligations.noteAgentActivity(taskId);
  }

  /** ISO-8601 timestamp of the latest qualifying agent activity, if any. */
  getLastAgentActivityAt(taskId: string): string | null {
    const at = this.deps.lastAgentActivityAt.get(taskId);
    return at === undefined ? null : new Date(at).toISOString();
  }

  /** Install the live delivery-status hook (sender mark refresh only). */
  setDeliveryStatusBroadcast(
    broadcast:
      | ((
          event: Extract<AgentEvent, { type: "collaboration_delivery" }>,
        ) => void)
      | null,
  ): void {
    this.deliveryStatusBroadcast = broadcast;
  }

  setRemoteChildWakeSource(check: (taskId: string) => boolean): void {
    this.remoteChildWakeSource = check;
  }

  rememberCollaborationSourceLabel(messageId: string, label: string): void {
    this.deps.collaborationSourceLabels.set(messageId, label);
  }

  /** True when the target still owes an open account to this source. */
  hasOpenObligation(sourceTaskId: string, targetTaskId: string): boolean {
    return this.deps.obligations.hasOpen(sourceTaskId, targetTaskId);
  }

  /** Cancel the target's obligation watchdog after a runtime reset. */
  abortObligationTurn(taskId: string): void {
    this.deps.obligations.abortTurn(taskId);
  }

  /** Cancel all process-local obligation scheduling (shutdown/tests). */
  dispose(): void {
    this.deps.obligations.dispose();
  }

  /**
   * Record one typed agent update for `targetTaskId`. `waiting` only records
   * the status; `done` and `blocked` settle the target's open account (or fall
   * back to the current parent when none is open) and are delivered there.
   * The account closes only after the update transaction commits.
   */
  // eslint-disable-next-line complexity -- one settlement selects local/account/external report ownership.
  settleAgentUpdate(
    targetTaskId: string,
    status: TaskUpdateStatus,
    body: string,
    recordReport?: (report: {
      targetTaskId: string;
      targetIsLocal: boolean;
    }) => void,
  ): {
    accountTargetTaskId: string | null;
    event: ReturnType<Store["recordAgentWorkflowUpdate"]>["event"];
    /**
     * For `waiting` with nothing visible to wake the task while it owes an
     * account: the silence window after which the requester is notified.
     */
    silenceWatchMs?: number;
  } {
    if (status === "waiting") {
      const { event } = this.deps.store.recordAgentWorkflowUpdate(
        targetTaskId,
        status,
        body,
        null,
        "waiting",
      );
      this.deps.obligations.noteUpdate(targetTaskId);
      // A child that owes this task an update, or a delivery already queued to
      // it, will wake it. Anything else (the agent's own background work, a
      // harness wakeup) is invisible here, so the silence watch covers it.
      const wakeSourceVisible =
        this.deps.obligations.hasOpenAsSource(targetTaskId) ||
        this.deps.store.countQueuedDeliveries(targetTaskId) > 0 ||
        this.deps.store.hasQueuedDispatchToChild(targetTaskId) ||
        this.remoteChildWakeSource?.(targetTaskId) === true;
      const watched =
        !wakeSourceVisible &&
        this.deps.obligations.noteUnwatchedWaiting(targetTaskId);
      return {
        accountTargetTaskId: null,
        event,
        ...(watched ? { silenceWatchMs: this.deps.obligations.silenceMs } : {}),
      };
    }
    const account = this.deps.obligations.peekSource(targetTaskId);
    const accountSource = account?.sourceTaskId;
    const task =
      accountSource === undefined
        ? this.deps.store.getTask(targetTaskId)
        : null;
    const localParentTaskId = task?.parent_id ?? null;
    const externalParentTaskId =
      account?.sourceKind === "external"
        ? account.sourceTaskId
        : account === undefined && localParentTaskId === null
          ? (task?.remote_parent_id ?? null)
          : null;
    const accountTargetTaskId =
      accountSource ?? localParentTaskId ?? externalParentTaskId;
    const { event } = this.deps.store.recordAgentWorkflowUpdate(
      targetTaskId,
      status,
      body,
      accountTargetTaskId,
      accountSource === undefined ? "fallback" : "settled",
      () => {
        if (!accountTargetTaskId) return;
        recordReport?.({
          targetTaskId: accountTargetTaskId,
          targetIsLocal:
            account?.sourceKind === "local" ||
            (account === undefined && localParentTaskId !== null),
        });
      },
    );
    // A failed transaction above leaves both the account and the marker alone.
    this.deps.obligations.noteUpdate(targetTaskId);
    if (accountSource !== undefined) this.deps.obligations.close(targetTaskId);
    return {
      accountTargetTaskId,
      event,
    };
  }

  /**
   * An agent's message that could not be delivered is reported to its sender.
   * When it is the dispatch behind the target's open account, that account
   * closes with the report. User and runtime messages report nothing.
   */
  private onDeliveryFailed(change: CollaborationDeliveryStatusChange): void {
    this.deps.collaborationSourceLabels.delete(change.messageId);
    const message = this.deps.store.getCollaborationMessage(change.messageId);
    if (message?.source_actor !== "agent") return;
    const open = this.deps.obligations.peekSource(change.recipientTaskId);
    if (change.sourceRemoteRole !== null) {
      if (
        open?.sourceKind === "external" &&
        open.sourceTaskId === message.source_task_id
      ) {
        this.deps.obligations.close(change.recipientTaskId);
      }
      return;
    }
    const text = `A message to the target was not delivered (${change.failureReason ?? "unknown"}).`;
    if (
      open?.sourceKind === "local" &&
      open.sourceTaskId === message.source_task_id
    ) {
      this.deps.obligations.noteTargetUnavailable(change.recipientTaskId, text);
      return;
    }
    this.deps.emitObligationNotice({
      reason: "target_removed",
      sourceTaskId: message.source_task_id,
      targetTaskId: change.recipientTaskId,
      message: text,
    });
  }

  /**
   * Queue one closing reminder to the target through the normal delivery path.
   * It is held while the target's turn runs and drained at the boundary.
   */
  submitObligationReminder(sourceTaskId: string, targetTaskId: string): void {
    const text = handoffReminderText();
    const messageId = randomUUID();
    // Audit metadata only: the recipient-visible row is written at drain. The
    // message id is recorded here so that row can recover which runtime message it
    // describes; the delivery row itself carries no kind.
    this.deps.store.saveEvent(
      targetTaskId,
      "handoff_reminder",
      {
        messageId,
        reason: "closing_reminder",
        sourceTaskId,
        targetTaskId,
        body: text,
      },
      { from_ref: "system" },
    );
    this.deps.store.createSystemDelivery({
      messageId,
      deliveryId: randomUUID(),
      fromTaskId: sourceTaskId,
      recipientTaskId: targetTaskId,
      body: text,
    });
    void this.deps.drainCollaborationDeliveries(targetTaskId);
  }

  /**
   * Persist one runtime notice to the account's source and queue it through the
   * normal delivery path. The event carries source, target, and reason; the
   * delivered body also names the target so two children stay distinguishable.
   */
  emitObligationNotice(notice: ObligationNotice): void {
    if (!this.deps.store.getTask(notice.sourceTaskId)) {
      const liveLink = this.deps.store.getExternalParentLink(
        notice.targetTaskId,
      );
      const remoteHost =
        liveLink?.remote_task_id === notice.sourceTaskId
          ? liveLink.remote_host
          : null;
      if (!remoteHost) return;
      const targetLabel =
        this.deps.store.getTaskIncludingDeleted(notice.targetTaskId)?.title ??
        "";
      try {
        this.deps.store.enqueueOutbox({
          remoteRole: "parent",
          remoteHost,
          category: "notice",
          data: {
            sourceTaskId: notice.sourceTaskId,
            targetTaskId: notice.targetTaskId,
            reason: notice.reason,
            message: notice.message,
            targetLabel,
          },
        });
      } catch (error) {
        log
          .scope("tasks")
          .warn("failed to enqueue external obligation notice", {
            sourceTaskId: notice.sourceTaskId,
            targetTaskId: notice.targetTaskId,
            reason: notice.reason,
            error: errorMessage(error),
          });
      }
      return;
    }
    const target = this.deps.store.getTaskIncludingDeleted(notice.targetTaskId);
    const messageId = randomUUID();
    const payload = {
      messageId,
      reason: notice.reason,
      sourceTaskId: notice.sourceTaskId,
      targetTaskId: notice.targetTaskId,
      message: notice.message,
    };
    this.deps.store.saveEvent(
      notice.sourceTaskId,
      "task_outcome_notice",
      payload,
      {
        from_ref: "system",
      },
    );
    // The machine fields stay on the audit event above. The body a person and
    // an agent read carries only what they cannot audit: the `message` sentence
    // already states what happened, and `target` names which child it happened
    // to. A `reason:` line would restate the sentence in machine shorthand.
    const body = formatFieldBlock([
      {
        label: "target",
        value: target?.title
          ? `${target.title} (${notice.targetTaskId})`
          : notice.targetTaskId,
      },
      { label: "message", value: notice.message },
    ]);
    this.deps.store.createSystemDelivery({
      messageId,
      deliveryId: randomUUID(),
      fromTaskId: notice.targetTaskId,
      recipientTaskId: notice.sourceTaskId,
      body,
    });
    void this.deps.drainCollaborationDeliveries(notice.sourceTaskId);
  }

  /** ACP envelope text for one drained message. */
  private deliveryEntry(message: CollaborationMessageRow): string {
    if (message.source_actor === "system") {
      // Not a message from a Task: the marker names the sender as the runtime,
      // which is what it is, without borrowing the task-reference grammar that
      // would make it look like a Task — titles repeat and would collide. The
      // fences still mark the body as quoted content, exactly as for a peer.
      return `Runtime message:\n---8<---\n${message.body}\n---8<---`;
    }
    // The full source id is the only reliable reply handle available to the
    // receiving agent today; label it explicitly. The quoted name is
    // deliberately not labeled "title" — titles change and can collide, so the
    // id stays the only thing presented as a precise handle. The body is
    // fenced verbatim between scissor lines so the agent never reads metadata
    // as instruction and the forwarding layer never rewrites the content.
    const sourceName = this.collaborationSourceLabel(message);
    return `From ${JSON.stringify(sourceName)} (task id ${message.source_task_id}):\n---8<---\n${message.body}\n---8<---`;
  }

  private collaborationSourceLabel(message: CollaborationMessageRow): string {
    return (
      this.deps.collaborationSourceLabels.get(message.id) ??
      this.deps.store.getTaskIncludingDeleted(message.source_task_id)?.title ??
      message.source_task_id.slice(0, 8)
    );
  }

  /** Write the recipient's one visible row for a just-drained message. */
  private projectDeliveredMessage(
    taskId: string,
    message: CollaborationMessageRow,
    targetLabel: string,
  ): void {
    // The delivery row is one shape for every message, so a runtime message
    // recovers which message it is from the audit event that queued it. Absent
    // a record there is no runtime message to name, and nothing is projected.
    let runtimeMessage: RuntimeMessageKind | undefined;
    if (message.source_actor === "system") {
      const recorded = this.deps.store.getRuntimeMessageKind(
        taskId,
        message.id,
        RUNTIME_MESSAGE_KINDS,
      );
      if (!isRuntimeMessageKind(recorded)) {
        // No record says what this message is, so there is no honest row to write.
        // The body still reaches the agent; only the transcript entry is skipped.
        slog.warn("runtime message record missing", {
          taskId: taskId.slice(0, 8),
          messageId: message.id.slice(0, 8),
        });
        return;
      }
      runtimeMessage = recorded;
    }
    const sourceLabel = this.collaborationSourceLabel(message);
    this.deps.store.saveEvent(
      taskId,
      "system_message",
      buildCollaborationSystemMessage({
        messageId: message.id,
        sourceTaskId: message.source_task_id,
        sourceLabel,
        targetTaskId: taskId,
        targetLabel,
        role: "target",
        body: message.body,
        runtimeMessage,
      }),
      { from_ref: `msg:${message.id}` },
    );
  }

  /**
   * Persist a bounded audit copy of the text handed to the target. This is not
   * part of the agent's control flow: it exists so an operator or parent can
   * prove what a child actually received. Truncation mirrors the history
   * projection, with `rawSize` as the size marker.
   */
  private persistCollaborationPromptAudit(
    taskId: string,
    messageIds: string[],
    text: string,
  ): void {
    // The audit is subordinate to delivery: a storage failure here must never
    // block the prompt, the delivery marking, or the retry bookkeeping.
    try {
      const rawSize = Buffer.byteLength(text, "utf8");
      const truncated = text.length > MAX_COLLABORATION_PROMPT_AUDIT;
      const bounded = truncated
        ? `${text.slice(0, MAX_COLLABORATION_PROMPT_AUDIT - 2)}\n…`
        : text;
      this.deps.store.saveEvent(
        taskId,
        "collaboration_prompt",
        { messageIds, text: bounded, truncated, rawSize },
        { from_ref: "system" },
      );
    } catch (error) {
      slog.warn("collaboration prompt audit failed", {
        taskId: taskId.slice(0, 8),
        error,
      });
    }
  }

  /**
   * Claim and submit a target's queued deliveries. Never rejects: callers fire
   * this without awaiting, and a shutdown or closed store must not surface as
   * an unhandled rejection.
   */
  async drainCollaborationDeliveries(
    taskId: string,
    providedBridge?: DeliveryBridge | null,
  ): Promise<boolean> {
    try {
      return await this.drainCollaborationDeliveriesOnce(
        taskId,
        providedBridge,
      );
    } catch (error) {
      slog.debug("collaboration delivery drain crashed", {
        taskId: taskId.slice(0, 8),
        error,
      });
      return false;
    }
  }

  private async drainCollaborationDeliveriesOnce(
    taskId: string,
    providedBridge?: DeliveryBridge | null,
  ): Promise<boolean> {
    const busyKind = this.deps.getGateBusyKind(taskId);
    if (busyKind === "agent") {
      slog.debug("collaboration delivery skipped", {
        taskId: taskId.slice(0, 8),
        reason: "busy",
      });
      return false;
    }
    // Enter a busy turn (which mints a new promptId) only when there is
    // something to deliver; otherwise the churn advances client turn
    // identity for nothing and can strand a finishing turn's terminator.
    if (this.deps.store.countQueuedDeliveries(taskId) === 0) return false;
    // Bash runs outside the ACP session, so it must not suppress a queued
    // collaboration turn. Record the overlap explicitly for diagnosis.
    if (busyKind === "bash") {
      slog.debug("collaboration delivery allowed during bash", {
        taskId: taskId.slice(0, 8),
      });
    }
    const bridge = await this.resolveDeliveryTransport(taskId, providedBridge);
    if (!bridge) {
      slog.debug("collaboration delivery skipped", {
        taskId: taskId.slice(0, 8),
        reason: "no_execution",
      });
      return false;
    }
    // Submission protocol: the transport resolution above may have awaited (it
    // can start an agent or take over a binding), so the admission check is
    // repeated here in one synchronous step that also *takes* the ACP prompt
    // slot. An interactive submit that raced the resolution either already
    // holds the slot (this drain stops) or will find it taken. bash is allowed
    // through: it runs outside the ACP session and does not occupy this slot.
    const submissionId = this.deps.reservePromptSubmission(taskId, {
      allowBash: true,
    });
    if (submissionId === null) {
      slog.debug("collaboration delivery skipped", {
        taskId: taskId.slice(0, 8),
        reason: "submission_taken",
      });
      return false;
    }
    this.deps.drainingCollaborationTasks.add(taskId);
    this.deps.syncBusy(taskId);
    try {
      try {
        await this.deps.ensureResumed(bridge, taskId);
      } catch (error) {
        slog.error("collaboration delivery resume failed", {
          taskId: taskId.slice(0, 8),
          error,
        });
        // A superseded attempt must leave the queue for the current execution.
        if (!this.deps.ownsPromptReservation(taskId, submissionId)) {
          return false;
        }
        // Nothing will retry these rows now; fail them and report the edge.
        this.deps.store.failQueuedDeliveries(taskId, "resume_failed");
        return false;
      }
      // The slot is held across the resume; a cancel, reload, or rotation
      // during it invalidates this attempt, so ownership is re-checked before
      // any delivery is claimed or submitted.
      if (!this.deps.ownsPromptReservation(taskId, submissionId)) {
        slog.debug("collaboration delivery skipped", {
          taskId: taskId.slice(0, 8),
          reason: "submission_lost",
        });
        return false;
      }
      const deliveries = this.deps.store.claimQueuedDeliveries(taskId);
      if (deliveries.length === 0) return false;
      const claimed = deliveries.map((delivery) => {
        const message = this.deps.store.getCollaborationMessage(
          delivery.message_id,
        );
        if (!message) {
          throw new Error(
            `Collaboration message missing: ${delivery.message_id}`,
          );
        }
        return { delivery, message };
      });
      this.armDelivered(
        taskId,
        claimed.map(({ message }) => message),
      );
      for (const { delivery, message } of claimed) {
        if (delivery.source_label) {
          this.rememberCollaborationSourceLabel(
            message.id,
            delivery.source_label,
          );
        }
      }
      const sourceActors = claimed.map(({ message }) => message.source_actor);
      const entries = claimed.map(({ message }) => this.deliveryEntry(message));
      // The receiver's rows appear now, at the turn boundary where the agent
      // actually gets them. Batched deliveries land together, and a row can no
      // longer sit in a turn that never saw it.
      const targetLabel =
        this.deps.store.getTaskIncludingDeleted(taskId)?.title ??
        taskId.slice(0, 8);
      for (const { message } of claimed) {
        this.projectDeliveredMessage(taskId, message, targetLabel);
        this.deps.collaborationSourceLabels.delete(message.id);
      }
      this.persistCollaborationPromptAudit(
        taskId,
        deliveries.map((delivery) => delivery.message_id),
        entries.join("\n\n"),
      );
      this.deps.store.updateTaskWorkflowStatus(taskId, "running");
      // The reservation→active transfer, and the claim to the prompt itself,
      // stay in this synchronous block: no awaited step may run between them.
      this.deps.releasePromptSubmission(taskId, submissionId, false);
      this.deps.drainingCollaborationTasks.delete(taskId);
      this.deps.beginAgentTurn(taskId, {
        // Classified from the batch this drain actually claimed, never from the
        // turn that ran before it: one user-authored row makes it the user's
        // turn, and an all-agent/system batch is the runtime's own turn.
        origin: turnOriginForDeliveryBatch(sourceActors),
        submissionId,
      });
      const lease = this.deps.currentLease(taskId);
      const promptId =
        this.deps.state.getState(taskId).runtime.busy?.promptId ?? undefined;
      this.notePromptSubmitted(taskId);
      const promptPromise = bridge.prompt(
        taskId,
        entries.join("\n\n"),
        undefined,
        promptId,
      );
      // `bridge.prompt` resolves when the turn ends and rejects only when the
      // agent refused the request before accepting it. Only that rejection
      // undoes the delivery; a turn that fails after acceptance stays delivered.
      const dispatchRejected = (error: unknown) => {
        if (!this.deps.leaseCurrent(lease)) {
          slog.debug("ignored dispatch rejection from a replaced execution", {
            taskId: taskId.slice(0, 8),
          });
          return;
        }
        slog.error("collaboration delivery rejected", {
          taskId: taskId.slice(0, 8),
          error,
        });
        this.deps.store.failRejectedDeliveries(
          deliveries.map((delivery) => delivery.id),
          "prompt_failed",
        );
        if (!this.deps.isCurrentPrompt(taskId, promptId)) return;
        // Same attribution as an ACP error event: a rejected delivery prompt
        // must not leave the target marked running.
        this.deps.store.updateTaskWorkflowStatus(taskId, "idle");
        this.deps.endTurn(taskId, { promptId });
      };
      void promptPromise.catch(dispatchRejected);
      return true;
    } catch (error) {
      slog.error("collaboration delivery drain failed", {
        taskId: taskId.slice(0, 8),
        error,
      });
      return false;
    } finally {
      // Release this attempt's slot before the drain marker so the busy→idle
      // edge still schedules the bounded unfinished-work recovery exactly once.
      this.deps.releasePromptSubmission(taskId, submissionId, false);
      if (this.deps.drainingCollaborationTasks.delete(taskId))
        this.deps.syncBusy(taskId);
    }
  }
}
