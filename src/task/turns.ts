import type { ChildProcess } from "node:child_process";
import type { AgentBridge } from "../bridge.ts";
import type { ObligationController } from "../obligation-controller.ts";
import type { Store } from "../store/index.ts";
import type {
  StreamingBufferStore,
  StreamingChunkCoords,
  StreamingSnapshot,
} from "../streaming-buffers.ts";
import type { TaskStateManager } from "../task-state.ts";
import type { PendingPermission } from "../types.ts";
import { interruptBashProc, requestBashStop } from "./bash.ts";
import {
  AgentNotReadyError,
  type OpenTurn,
  type PublicPendingPermission,
  type RecoveryOrigin,
  type TaskCancelResult,
  type Turn,
  type TurnOrigin,
} from "./types.ts";

/**
 * The membership half of the turn slot.
 *
 * `Set` is what other code and tests already read (`has`, `size`, iteration),
 * so the slot keeps that shape and hangs the turn's metadata off it. Every
 * write goes through here, which is why an entry and its `origin` cannot
 * disagree: dropping the member drops the metadata, and adding one without an
 * explicit origin means the task's own turn (`interactive`).
 *
 * Membership means "this task's ACP prompt is live right now", so it never
 * outlives the task: deletion, cascade and GC all reach `releaseTaskRuntime`,
 * which ends the turn, and a hard delete drops the runtime state entirely.
 */
export class TurnSlotSet extends Set<string> {
  private readonly turns: Map<string, OpenTurn>;

  constructor(turns: Map<string, OpenTurn>) {
    super();
    this.turns = turns;
  }

  override add(taskId: string): this {
    super.add(taskId);
    if (!this.turns.has(taskId))
      this.turns.set(taskId, { origin: "interactive" });
    return this;
  }

  override delete(taskId: string): boolean {
    this.turns.delete(taskId);
    return super.delete(taskId);
  }

  override clear(): void {
    this.turns.clear();
    super.clear();
  }
}

function projectPendingPermission(
  p: PendingPermission,
): PublicPendingPermission {
  return {
    requestId: p.requestId,
    toolName: "",
    title: p.title,
    options: p.options.map((o) => ({
      optionId: o.optionId,
      label: o.label,
      ...(o.kind ? { kind: o.kind } : {}),
    })),
  };
}

export interface TaskTurnsDeps {
  store: Store;
  state: TaskStateManager;
  obligations: ObligationController;
  streamingBuffers: StreamingBufferStore;
  openTurns: Map<string, OpenTurn>;
  activePrompts: Set<string>;
  creatingTasks: Set<string>;
  rebuildingTasks: Set<string>;
  restoringTasks: Set<string>;
  pendingPromptSubmissions: Map<string, number>;
  cancelledPromptSubmissions: Set<number>;
  drainingCollaborationTasks: Set<string>;
  compactingTasks: Set<string>;
  rotatingTasks: Set<string>;
  runningBashProcs: Map<string, ChildProcess>;
  interruptedBashProcs: WeakSet<ChildProcess>;
  pendingPermissions: Map<string, PendingPermission>;
  scheduleUnfinishedWorkRecovery(taskId: string, origin: RecoveryOrigin): void;
  syncBusy(
    taskId: string,
    promptId?: string | null,
    recoveryOrigin?: RecoveryOrigin,
  ): void;
}

export class TaskTurnsController {
  private readonly deps: TaskTurnsDeps;
  private nextPromptNumber = 0;
  private nextPromptSubmissionNumber = 0;

  constructor(deps: TaskTurnsDeps) {
    this.deps = deps;
  }

  /**
   * True when anything other than a creation claim holds work on the task.
   *
   * Used only by the rollback delete: waiving the caller's own creation claim
   * must never waive a turn, a restore, a rotation or a bash run that someone
   * else started on the same task.
   */
  hasOtherWorkClaims(taskId: string): boolean {
    return (
      this.deps.rebuildingTasks.has(taskId) ||
      this.deps.restoringTasks.has(taskId) ||
      this.deps.pendingPromptSubmissions.has(taskId) ||
      this.deps.drainingCollaborationTasks.has(taskId) ||
      this.deps.activePrompts.has(taskId) ||
      this.deps.compactingTasks.has(taskId) ||
      this.deps.rotatingTasks.has(taskId) ||
      this.deps.runningBashProcs.has(taskId)
    );
  }

  private getActiveTaskWorkKind(
    taskId: string,
    opts: { includeRestoring: boolean },
  ): "agent" | "bash" | null {
    if (this.deps.creatingTasks.has(taskId)) return "agent";
    // An exit's replacement Root is made live by the exit itself, outside the
    // tree lock. The claim covers resolve -> session/new -> binding commit so a
    // `/clear` or a second exit cannot start against the binding it is about to
    // replace.
    if (this.deps.rebuildingTasks.has(taskId)) return "agent";
    // Restoring is work too: `resumeTask` awaits ACP `loadSession` while the
    // task's stored binding is still the one being loaded. Leaving it out of
    // the busy gate let a `/clear` replace the execution the restore was about
    // to make live. It is included in the gate face and excluded from the
    // rendering face, which is what `includeRestoring` selects.
    if (opts.includeRestoring && this.deps.restoringTasks.has(taskId))
      return "agent";
    if (this.deps.pendingPromptSubmissions.has(taskId)) return "agent";
    if (this.deps.drainingCollaborationTasks.has(taskId)) return "agent";
    if (this.deps.activePrompts.has(taskId)) return "agent";
    if (this.deps.compactingTasks.has(taskId)) return "agent";
    if (this.deps.rotatingTasks.has(taskId)) return "agent";
    if (this.deps.runningBashProcs.has(taskId)) return "bash";
    return null;
  }

  /** Pure read of current in-flight streaming preview and watermark. */
  getStreamingSnapshot(taskId: string): StreamingSnapshot {
    return this.deps.streamingBuffers.snapshot(taskId);
  }

  /** Flush assistant/thinking buffers to store. */
  flushBuffers(taskId: string): void {
    this.flushAssistantBuffer(taskId);
    this.flushThinkingBuffer(taskId);
  }

  /** Flush only the assistant message buffer to store. */
  flushAssistantBuffer(taskId: string): void {
    const seg = this.deps.streamingBuffers.takeAssistant(taskId);
    if (seg && this.deps.store.getTask(taskId)) {
      this.deps.store.saveEvent(
        taskId,
        "assistant_message",
        { text: seg.text, epoch: seg.epoch, segmentId: seg.segmentId },
        { from_ref: "agent" },
      );
    }
  }

  /** Flush only the thinking buffer to store. */
  flushThinkingBuffer(taskId: string): void {
    const seg = this.deps.streamingBuffers.takeThinking(taskId);
    if (seg && this.deps.store.getTask(taskId)) {
      this.deps.store.saveEvent(
        taskId,
        "thinking",
        { text: seg.text, epoch: seg.epoch, segmentId: seg.segmentId },
        { from_ref: "agent" },
      );
    }
  }

  /** Append to assistant message buffer. */
  appendAssistant(taskId: string, text: string): StreamingChunkCoords {
    return this.deps.streamingBuffers.appendAssistant(taskId, text);
  }

  /** Append to thinking buffer. */
  appendThinking(taskId: string, text: string): StreamingChunkCoords {
    return this.deps.streamingBuffers.appendThinking(taskId, text);
  }

  getBusyKind(taskId: string): "agent" | "bash" | null {
    return this.busyKindFor(taskId, { includeRestoring: false });
  }

  /**
   * The gate face: busy sources that must block a state-changing operation,
   * *including* an in-flight restore.
   *
   * `/clear`, delete, Root exit, rotation, sharing, and the obligation
   * dispatcher ask this, because they act on or into an execution that is not
   * settled yet. A restore is invisible to the user and must not be invisible
   * to them.
   */
  getGateBusyKind(taskId: string): "agent" | "bash" | null {
    return this.busyKindFor(taskId, { includeRestoring: true });
  }

  /**
   * The two faces differ only in whether an in-flight restore counts.
   *
   * A prompt submission asks for the gate without the restore, because it waits
   * for that restore (`ensureResumed` shares one resume per task) instead of
   * reporting it as busy. Nothing else is excluded anywhere: a live turn, a
   * reserved submission, bash, compaction, and a rotation refuse in both faces.
   */
  private busyKindFor(
    taskId: string,
    opts: { includeRestoring: boolean },
  ): "agent" | "bash" | null {
    if (this.deps.creatingTasks.has(taskId)) return "agent";
    if (this.deps.pendingPromptSubmissions.has(taskId)) return "agent";
    if (this.deps.activePrompts.has(taskId)) return "agent";
    if (this.deps.compactingTasks.has(taskId)) return "agent";
    return this.getActiveTaskWorkKind(taskId, opts);
  }

  /**
   * Busy sources that still block a rotation *started by this task's own
   * compaction turn*. The compaction path holds `compactingTasks` and an
   * active prompt on the task by design, so those two are the only excluded
   * sources; everything else (a restore, a queued submission, a drain) still
   * refuses the rotation.
   */
  getBusyKindForOwnRotation(taskId: string): "agent" | "bash" | null {
    if (this.deps.creatingTasks.has(taskId)) return "agent";
    if (this.deps.restoringTasks.has(taskId)) return "agent";
    if (this.deps.pendingPromptSubmissions.has(taskId)) return "agent";
    if (this.deps.drainingCollaborationTasks.has(taskId)) return "agent";
    if (this.deps.rotatingTasks.has(taskId)) return "agent";
    if (this.deps.runningBashProcs.has(taskId)) return "bash";
    return null;
  }

  /**
   * The task's open turn, or null when nothing holds its ACP prompt slot.
   *
   * This is the authorization-side read (P5-b): live means the slot has a
   * member, and `origin` says who opened it. It is deliberately *not* the
   * fail-open cleanup guard (`isCurrentPrompt`).
   */
  getTurn(taskId: string): Turn | null {
    const open = this.deps.openTurns.get(taskId);
    if (!open || !this.deps.activePrompts.has(taskId)) return null;
    const busy = this.deps.state.getState(taskId).runtime.busy;
    return {
      kind: "agent",
      promptId: busy?.kind === "agent" ? (busy.promptId ?? null) : null,
      origin: open.origin,
      cancelRequested: open.cancelRequested === true,
      ...(open.submissionId === undefined
        ? {}
        : { submissionId: open.submissionId }),
    };
  }

  /** True when the task's slot holds a live agent turn. */
  hasAgentTurn(taskId: string): boolean {
    return this.deps.activePrompts.has(taskId);
  }

  /**
   * Open the task's turn with an explicitly assigned origin, then project busy.
   *
   * Every real ACP submission calls this with its own origin; nothing inherits
   * the previous turn's value. The prompt id is minted by `syncBusy` as before
   * and read back by the caller, so there is still exactly one turn identity.
   */
  beginAgentTurn(
    taskId: string,
    opts: { origin: TurnOrigin; submissionId?: number },
  ): void {
    this.deps.openTurns.set(taskId, {
      origin: opts.origin,
      ...(opts.submissionId === undefined
        ? {}
        : { submissionId: opts.submissionId }),
    });
    this.deps.activePrompts.add(taskId);
    this.deps.syncBusy(taskId);
  }

  /**
   * Close the task's turn: drop its origin, release membership, re-project busy.
   *
   * This is the one exit. `promptId` is the pre-existing late-cleanup guard and
   * keeps its exact semantics (`isCurrentPrompt`): a superseded turn whose
   * `finally` lands after the next turn opened must not release that new turn.
   * An absent id means "the caller knows this path is the owner" (teardowns).
   *
   * `sync: false` is for callers that must project busy themselves — the
   * teardown paths reset or delete the whole runtime, and `/compact` closes its
   * own two busy sources in one patch.
   */
  endTurn(
    taskId: string,
    opts?: {
      promptId?: string;
      recoveryOrigin?: RecoveryOrigin;
      sync?: boolean;
    },
  ): boolean {
    if (!this.isCurrentPrompt(taskId, opts?.promptId)) return false;
    const wasOpen = this.deps.activePrompts.delete(taskId);
    // No prompt is running after this point. The turn-end check still sees
    // whether this turn carried an update; only the silence watchdog stops.
    this.deps.obligations.clearTurnWatcher(taskId);
    if (opts?.sync !== false) {
      this.deps.syncBusy(
        taskId,
        undefined,
        opts?.recoveryOrigin ?? "busy_idle",
      );
    }
    return wasOpen;
  }

  /**
   * True when `promptId` still names the task's live turn. A turn can
   * outlive its own supertask — cancelling one and immediately starting
   * another interleaves them — and its terminal work must not clear state
   * that now belongs to the replacement. An absent id is treated as current
   * so callers predating turn identity keep their old behaviour.
   */
  isCurrentPrompt(taskId: string, promptId: string | undefined): boolean {
    if (!promptId) return true;
    const current = this.deps.state.getState(taskId).runtime.busy?.promptId;
    return current == null || current === promptId;
  }

  /** True when `promptId` is still the task's live agent turn. */
  isTurnRunning(taskId: string, promptId: string): boolean {
    const busy = this.deps.state.getState(taskId).runtime.busy;
    return busy?.kind === "agent" && busy.promptId === promptId;
  }

  /** Live execution source for task_list telemetry. */
  getExecutionState(taskId: string): "idle" | "agent" | "bash" {
    return this.getBusyKind(taskId) ?? "idle";
  }

  /**
   * Reserve the task's one prompt submission slot.
   *
   * `allowRestoring` is for the prompt route, which waits for the restore a
   * read started instead of reporting it as busy. `allowBash` is for the
   * runtime submissions (collaboration drain, closing reminder), which run
   * beside a bash command by design: bash is not an ACP turn and does not
   * occupy the ACP prompt slot. The slot is otherwise exclusive: a second
   * submission, a live turn, or a rotation refuses.
   */
  reservePromptSubmission(
    taskId: string,
    opts?: { allowRestoring?: boolean; allowBash?: boolean },
  ): number | null {
    // The prompt route waits for the restore a read started, so the restore
    // alone must not refuse the slot; everything else still refuses.
    const includeRestoring = opts?.allowRestoring !== true;
    const busyKind = this.busyKindFor(taskId, { includeRestoring });
    if (busyKind !== null && !(busyKind === "bash" && opts?.allowBash)) {
      return null;
    }
    const submissionId = ++this.nextPromptSubmissionNumber;
    this.deps.pendingPromptSubmissions.set(taskId, submissionId);
    return submissionId;
  }

  /**
   * True while this submission still owns the slot it reserved. A cancel,
   * reload, rotation, or a newer reservation drops it; a continuation that
   * resumes after one of those must not submit.
   */
  ownsPromptReservation(taskId: string, submissionId: number): boolean {
    return (
      this.deps.pendingPromptSubmissions.get(taskId) === submissionId &&
      !this.deps.cancelledPromptSubmissions.has(submissionId)
    );
  }

  cancelPendingPromptSubmission(taskId: string): boolean {
    const submissionId = this.deps.pendingPromptSubmissions.get(taskId);
    if (submissionId === undefined) return false;
    this.deps.cancelledPromptSubmissions.add(submissionId);
    return true;
  }

  /** Cancel the current execution without deleting or retiring the Task. */
  // eslint-disable-next-line complexity -- preserves the cancel race/state machine in one operation.
  async cancelTaskExecution(
    taskId: string,
    bridge: Pick<AgentBridge, "cancel"> | null,
    cancelTimeoutMs: number,
  ): Promise<TaskCancelResult> {
    const hadAgentPrompt = this.deps.activePrompts.has(taskId);
    const hadPendingPrompt = this.cancelPendingPromptSubmission(taskId);
    const hadBash = this.deps.runningBashProcs.has(taskId);
    if (!hadAgentPrompt && !hadPendingPrompt && !hadBash) {
      return { status: "idle", workPending: false };
    }

    const cancelledPromptId = hadAgentPrompt
      ? (this.deps.state.getState(taskId).runtime.busy?.promptId ?? null)
      : null;

    const proc = this.deps.runningBashProcs.get(taskId);
    if (proc) {
      // First cancel: one polite signal plus the bounded escalation. A repeat
      // skips the grace period and kills.
      if (this.deps.interruptedBashProcs.has(proc))
        interruptBashProc(proc, true);
      else requestBashStop(proc);
      this.deps.interruptedBashProcs.add(proc);
    }
    if (hadAgentPrompt && !bridge) throw new AgentNotReadyError(taskId);
    if (hadAgentPrompt && bridge) {
      // Stamp the intent on the turn *before* the transport round trip, in one
      // synchronous block: the target may finish this turn (with an ordinary
      // stop reason) while `cancel` is still awaiting, and both consumers — the
      // boundary's reminder decision and the reminder submission's fence — must
      // still see that this turn was asked to stop. The flag lives on the turn
      // record, so it is released with the turn by `endTurn` and cannot leak
      // into the next one.
      const intentTurn = this.deps.openTurns.get(taskId);
      if (intentTurn) intentTurn.cancelRequested = true;
      await bridge.cancel(taskId);
      const busy = this.deps.state.getState(taskId).runtime.busy;
      const stillCancellingSamePrompt =
        this.deps.activePrompts.has(taskId) &&
        busy?.kind === "agent" &&
        busy.promptId === cancelledPromptId;
      if (stillCancellingSamePrompt) {
        this.deps.state.markCancelRequested(taskId);
      }
    }

    const busyAfterCancel = this.deps.state.getState(taskId).runtime.busy;
    const cancelPending =
      hadAgentPrompt &&
      this.deps.activePrompts.has(taskId) &&
      busyAfterCancel?.kind === "agent" &&
      busyAfterCancel.promptId === cancelledPromptId;
    if (cancelPending && cancelTimeoutMs > 0) {
      this.deps.state.armCancelSafety(taskId, cancelTimeoutMs);
    }
    this.deps.syncBusy(taskId);
    const workPending = cancelPending || hadBash;
    const replacementPromptActive =
      hadAgentPrompt &&
      ((this.deps.activePrompts.has(taskId) &&
        busyAfterCancel?.kind === "agent" &&
        busyAfterCancel.promptId !== cancelledPromptId) ||
        this.deps.pendingPromptSubmissions.has(taskId));
    return {
      status: workPending
        ? "cancelling"
        : replacementPromptActive
          ? "superseded"
          : "cancelled",
      workPending,
    };
  }

  isPromptSubmissionCancelled(submissionId: number): boolean {
    return this.deps.cancelledPromptSubmissions.has(submissionId);
  }

  releasePromptSubmission(
    taskId: string,
    submissionId: number,
    sync = true,
  ): void {
    if (this.deps.pendingPromptSubmissions.get(taskId) === submissionId) {
      this.deps.pendingPromptSubmissions.delete(taskId);
    }
    this.deps.cancelledPromptSubmissions.delete(submissionId);
    if (sync) this.deps.syncBusy(taskId);
  }

  /**
   * Recompute busy from active prompts/bash procs and patch the state manager.
   * Call this immediately after mutating the turn slot / runningBashProcs so
   * the frontend snapshot stays in sync via `state_patch` broadcast. It stays a
   * pure projection: it never decides who owns the turn.
   *
   * `promptId` attaches to an agent busy transition (ignored otherwise). If
   * omitted when staying agent-busy, the existing promptId is preserved.
   */
  syncBusy(
    taskId: string,
    promptId?: string | null,
    recoveryOrigin: RecoveryOrigin = "busy_idle",
  ): void {
    const kind = this.getBusyKind(taskId);
    const current = this.deps.state.getState(taskId).runtime.busy;
    if (kind === null) {
      const becameIdle = current !== null;
      if (becameIdle) {
        this.deps.state.patch(taskId, { runtime: { busy: null } });
        // Every busy→idle transition retries unfinished work. The condition
        // deliberately checks only queued deliveries or handoff debt, not the
        // busy source, so a future busy source cannot silently strand work.
        // Keep this deferred: the synchronous terminator broadcast must land
        // before the drain's busy patch, or clients can treat that terminator
        // as superseded and strand its pending tool/permission UI.
        this.deps.scheduleUnfinishedWorkRecovery(taskId, recoveryOrigin);
      }
      // Also clear any pending cancel safety net now that we are idle.
      this.deps.state.clearCancelSafety(taskId);
      return;
    }
    const nextPromptId =
      kind === "agent"
        ? (promptId ??
          (current?.kind === "agent"
            ? current.promptId
            : `prompt-${++this.nextPromptNumber}`))
        : null;
    const sameWork =
      current?.kind === kind && current.promptId === nextPromptId;
    if (sameWork) return;
    this.deps.state.patch(taskId, {
      runtime: {
        busy: {
          kind: kind,
          since:
            current?.kind === kind ? current.since : new Date().toISOString(),
          promptId: nextPromptId,
          cancelStatus: null,
        },
      },
    });
  }

  /**
   * Public projection of pending permission requests for one task (or all
   * tasks). The internal `execution` provenance — the source agent and the
   * lease the request arrived under — is deliberately dropped: it is the
   * server's own authorization fact, never a client-facing one.
   */
  getPendingPermissions(taskId?: string): PublicPendingPermission[] {
    const perms = [...this.deps.pendingPermissions.values()];
    return (taskId ? perms.filter((p) => p.taskId === taskId) : perms).map(
      projectPendingPermission,
    );
  }

  /**
   * Re-derive runtime.pendingPermissions from the Map and push via state_patch.
   * Call this after every mutation of `pendingPermissions` so the frontend
   * snapshot stays authoritative.
   */
  syncPendingPermissions(taskId: string): void {
    const forTask = [...this.deps.pendingPermissions.values()]
      .filter((p) => p.taskId === taskId)
      .map(projectPendingPermission);
    this.deps.state.patch(taskId, {
      runtime: { pendingPermissions: forTask },
    });
  }
}
