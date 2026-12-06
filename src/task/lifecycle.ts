import type { McpServer as AcpMcpServer } from "@agentclientprotocol/sdk";
import type { ChildProcess } from "node:child_process";
import { rm, stat } from "node:fs/promises";
import { join } from "node:path";
import {
  AgentUnavailableError,
  type AgentEnvironment,
} from "../agent-registry.ts";
import type { LabelMap } from "../attachment-labels.ts";
import type {
  ExecutionAuthority,
  ExecutionLease,
} from "../execution-authority.ts";
import { log } from "../log.ts";
import type { ObligationController } from "../obligation-controller.ts";
import {
  isEmptyExecutionSlot,
  type ArchiveTaskResult,
  type DeletedExternalParent,
  type Store,
  type TaskDelete,
  type TaskRow,
} from "../store/index.ts";
import type { StreamingBufferStore } from "../streaming-buffers.ts";
import {
  runSynchronizedDelete,
  type DeleteFlowOptions,
  type RemoteTaskDeleter,
} from "../task-delete.ts";
import type { TaskStateManager } from "../task-state.ts";
import type { TaskTreeLock, TaskTreeLockRelease } from "../task-tree-lock.ts";
import {
  errorMessage,
  type ConfigOption,
  type PendingPermission,
} from "../types.ts";
import {
  AgentNotReadyError,
  InvalidTaskDirectoryError,
  ROTATION_TITLES,
  TaskBusyError,
  TaskNotFoundError,
  rotationBody,
  type RecoveryOrigin,
  type RotationReason,
  type SessionBridge,
  type SessionCapabilityPort,
  type TaskExecution,
} from "./types.ts";

const slog = log.scope("task");

/** Minimum age (seconds) before an empty task is eligible for cleanup. */
const EMPTY_TASK_MIN_AGE_S = 60;

export interface TaskLifecycleDeps {
  store: Store;
  dataDir: string;
  state: TaskStateManager;
  authority: ExecutionAuthority;
  agents: AgentEnvironment;
  obligations: ObligationController;
  streamingBuffers: StreamingBufferStore;
  liveTasks: Set<string>;
  creatingTasks: Set<string>;
  rebuildingTasks: Set<string>;
  compactingTasks: Set<string>;
  rotatingTasks: Set<string>;
  activePrompts: Set<string>;
  pendingPromptSubmissions: Map<string, number>;
  cancelledPromptSubmissions: Set<number>;
  drainingCollaborationTasks: Set<string>;
  runningBashProcs: Map<string, ChildProcess>;
  pendingPermissions: Map<string, PendingPermission>;
  pendingWorkRecoveries: Set<string>;
  lastAgentActivityAt: Map<string, number>;
  publishedWarmIdentity: Map<string, string>;
  attachmentLabelCache: Map<string, LabelMap>;
  treeLock: TaskTreeLock;
  sessionCapabilities?: SessionCapabilityPort;
  attachExecutionBridge<T extends SessionBridge>(bridge: T): string;
  bridgeAgentId(bridge: SessionBridge): string;
  agentsForTask(taskId: string): string | undefined;
  liveTask(taskId: string): TaskRow | undefined;
  resolveTaskCwd(cwd: string | undefined, fallback?: string): string;
  buildMcpServerForExecution(
    taskId: string,
    agentId: string,
    mode: "attach" | "replace" | "restore",
  ): { servers: AcpMcpServer[]; token: string } | undefined;
  buildNewTaskOptions(mcpServers: AcpMcpServer[] | undefined): {
    mcpServers?: AcpMcpServer[];
  };
  createAgentSession(
    bridge: SessionBridge,
    taskId: string,
    cwd: string,
    options: { mcpServers?: AcpMcpServer[] },
    capabilityToken?: string,
  ): Promise<{ sessionId: string; configOptions: ConfigOption[] }>;
  endCreatingClaim(taskId: string): void;
  currentLease(taskId: string): ExecutionLease | null;
  promoteCapability(token: string | undefined, taskId: string): void;
  retireExecution(
    taskId: string,
    agentId: string | null,
    agentSessionId: string | null,
  ): void;
  zeroExecutionConfig<
    T extends Pick<TaskRow, "model" | "mode" | "reasoning_effort">,
  >(
    taskId: string,
    task: T,
    lease: ExecutionLease | null,
  ): T;
  restoreTaskConfig(
    bridge: SessionBridge,
    taskId: string,
    configOptions: ConfigOption[],
    task: Pick<TaskRow, "mode" | "reasoning_effort" | "model">,
    lease?: ExecutionLease | null,
  ): Promise<ConfigOption[]>;
  adoptReportedExecutionConfig(
    taskId: string,
    configOptions: ConfigOption[],
    lease: ExecutionLease | null,
  ): void;
  applyStoredConfigUnderLease(
    taskId: string,
    configOptions: ConfigOption[],
    task: Pick<TaskRow, "id" | "model" | "mode" | "reasoning_effort">,
    lease: ExecutionLease | null,
  ): ConfigOption[];
  getGateBusyKind(taskId: string): "agent" | "bash" | null;
  getBusyKindForOwnRotation(taskId: string): "agent" | "bash" | null;
  hasOtherWorkClaims(taskId: string): boolean;
  endTurn(
    taskId: string,
    opts?: {
      promptId?: string;
      recoveryOrigin?: RecoveryOrigin;
      sync?: boolean;
    },
  ): boolean;
  syncBusy(
    taskId: string,
    promptId?: string | null,
    recoveryOrigin?: RecoveryOrigin,
  ): void;
  syncPendingPermissions(taskId: string): void;
  abortObligationTurn(taskId: string): void;
  requestBashStop(taskId: string): void;
  resolveTaskExecution(taskId: string): Promise<TaskExecution>;
  warmTaskExecution(taskId: string): Promise<void>;
  restartBridge(bridge: SessionBridge): Promise<void>;
}

/** An agent whose process a reload restarted, as it reported itself. */
type ReloadedAgent = { agentId: string; name: string; version: string };

export class TaskLifecycleController {
  private readonly deps: TaskLifecycleDeps;
  private remoteTaskDeleter: RemoteTaskDeleter | undefined;

  private readonly deleteStoreOptions = {
    hasOpenExternalAccount: (tId: string, pId: string) => {
      const open = this.deps.obligations.peekSource(tId);
      return open?.sourceKind === "external" && open.sourceTaskId === pId;
    },
  };

  constructor(deps: TaskLifecycleDeps) {
    this.deps = deps;
  }

  /**
   * Lock the lineage needed to mutate a task subtree. The lock request is
   * recomputed after acquisition so a concurrent reparent/delete cannot leave
   * us holding a stale path.
   */
  async acquireTaskTreeMutationLock(
    taskId: string,
  ): Promise<TaskTreeLockRelease> {
    for (;;) {
      const lineage = this.deps.store.getTaskLineage(taskId);
      if (!lineage) throw new TaskNotFoundError(taskId);
      const release = await this.deps.treeLock.acquire({
        shared: lineage.slice(0, -1),
        exclusive: [lineage[lineage.length - 1]],
      });
      const current = this.deps.store.getTaskLineage(taskId);
      if (
        current?.length === lineage.length &&
        current.every((id, index) => id === lineage[index])
      ) {
        return release;
      }
      release();
      if (!current) throw new TaskNotFoundError(taskId);
    }
  }

  /**
   * Task ids whose **current execution** belongs to `agentId`. Whole-agent
   * operations (reload, disconnect, restart) use this so they never touch a
   * task another agent carries.
   */
  taskIdsForAgent(agentId: string): string[] {
    // Whole-agent cleanup must see archived trees too: their executions are
    // just as real as the active tree's.
    return this.deps.store
      .listTasks({ agentId })
      .concat(this.deps.store.listTasks({ agentId, archived: true }))
      .map((task) => task.id);
  }

  /**
   * Drop the runtime facts that belonged to one agent's process: pending
   * permissions, streaming markers, plans, usage, busy claims, live-task
   * membership, and the agent's cached process state. Tasks carried by other
   * agents keep theirs.
   */
  clearAgentRuntime(agentId: string): void {
    const ids = this.taskIdsForAgent(agentId);
    const idSet = new Set(ids);
    for (const [requestId, permission] of this.deps.pendingPermissions) {
      if (idSet.has(permission.taskId)) {
        this.deps.pendingPermissions.delete(requestId);
      }
    }
    for (const id of ids) {
      this.deps.pendingWorkRecoveries.delete(id);
      this.deps.lastAgentActivityAt.delete(id);
    }
    const busyTaskIds = new Set([
      ...this.deps.activePrompts,
      ...this.deps.pendingPromptSubmissions.keys(),
      ...this.deps.drainingCollaborationTasks,
    ]);
    for (const id of busyTaskIds) {
      if (!idSet.has(id)) continue;
      this.deps.abortObligationTurn(id);
      this.deps.state.patch(id, { runtime: { busy: null } });
    }
    for (const [id, submissionId] of this.deps.pendingPromptSubmissions) {
      if (idSet.has(id)) this.deps.cancelledPromptSubmissions.add(submissionId);
    }
    for (const id of idSet) {
      // The agent's process is gone, so its turns are too. Teardown projects
      // busy itself below, hence `sync: false`.
      this.deps.endTurn(id, { sync: false });
      this.deps.pendingPromptSubmissions.delete(id);
      // A bash run is app-local but the task is losing its runtime here. Ask
      // it to stop (with a bounded escalation) and keep the handle registered:
      // the process still owns stdout/stderr and its `close` is what clears the
      // task's busy state.
      this.deps.requestBashStop(id);
      this.deps.liveTasks.delete(id);
      this.deps.syncPendingPermissions(id);
    }
    this.deps.state.clearStreaming(ids);
    this.deps.state.clearPlans(ids);
    this.deps.state.clearContextUsage(ids);
    this.deps.agents.existing(agentId)?.resetProcessState();
  }

  /** Clear active stream markers for one agent's tasks after its teardown. */
  clearAgentStreaming(agentId: string): void {
    this.deps.state.clearStreaming(this.taskIdsForAgent(agentId));
  }

  /**
   * Drop live state for tasks that the store cleaned as empty. Retirement uses
   * the agent recorded on the removed binding, never a default adapter.
   */
  private cleanupEmptyTasks(): void {
    const cleaned = this.deps.store.deleteEmptyTasks(EMPTY_TASK_MIN_AGE_S);
    for (const entry of cleaned) {
      if (entry.agentSessionId) {
        this.deps.retireExecution(
          entry.id,
          entry.agentId,
          entry.agentSessionId,
        );
      }
      // The row is gone: release everything the task accumulated, not just the
      // live-task flag. A task that was read once has a runtime state row and a
      // generation entry that would otherwise outlive it.
      this.releaseTaskRuntime(entry.id, "hard");
    }
    if (cleaned.length > 0)
      slog.info("cleaned empty task(s)", { count: cleaned.length });
  }

  /**
   * Empty-task GC scans all branches, so it gets a short Root-exclusive lock.
   * It is best-effort: an active branch mutation wins and a later create will
   * get another opportunity to run the cleanup.
   */
  tryCleanupEmptyTasks(): void {
    const release = this.deps.treeLock.tryAcquire({
      exclusive: [this.deps.store.rootTaskId],
    });
    if (!release) return;
    try {
      this.cleanupEmptyTasks();
    } finally {
      release();
    }
  }

  /**
   * Rotate only the ACP execution for a stable WebAgent task.
   * The old execution remains persisted as historical binding provenance.
   */
  async clearTask(
    bridge: SessionBridge,
    taskId: string,
    cwd?: string,
    opts: {
      preservePendingCompactSummary?: boolean;
      preserveRuntimeState?: boolean;
      /** The compaction path owns its own busy source and may rotate inside it. */
      allowCompacting?: boolean;
      /**
       * Why the owner is changing. Rotations that name a reason leave a
       * transcript line; internal replacements (compaction) stay silent.
       */
      reason?: RotationReason;
    } = {},
  ): Promise<{ taskId: string; configOptions: ConfigOption[] }> {
    this.deps.attachExecutionBridge(bridge);
    // One synchronous gate: the final busy recheck and the `rotating` claim
    // must happen in the same block with no await between them. A caller that
    // checked busy before awaiting a request body would otherwise rotate a
    // task that started restoring in that window.
    if (this.deps.rotatingTasks.has(taskId)) {
      throw new Error(`Task is already being rotated: ${taskId}`);
    }
    const busyForRotation = opts.allowCompacting
      ? this.deps.getBusyKindForOwnRotation(taskId)
      : this.deps.getGateBusyKind(taskId);
    if (busyForRotation !== null) {
      throw new TaskBusyError(taskId, this.deps.store.getTaskPath(taskId));
    }
    this.deps.rotatingTasks.add(taskId);
    // Other clients watching this task see busy for the whole rotation
    // window instead of racing into a 409.
    this.deps.syncBusy(taskId);
    try {
      const result = await this.clearTaskImpl(
        bridge,
        taskId,
        cwd,
        opts.preserveRuntimeState,
        opts.reason,
      );
      if (!opts.preservePendingCompactSummary) {
        this.deps.store.clearPendingCompactSummary(taskId);
      }
      return result;
    } finally {
      this.deps.rotatingTasks.delete(taskId);
      // Skip the idle sync when the task was hard-deleted mid-rotation
      // (parent cascade): syncBusy would lazily re-create a stale runtime
      // state row that releaseTaskRuntime had already dropped.
      if (this.deps.store.getTaskIncludingDeleted(taskId)) {
        this.deps.syncBusy(taskId);
      }
    }
  }

  private async clearTaskImpl(
    bridge: SessionBridge,
    taskId: string,
    cwd?: string,
    preserveRuntimeState = false,
    reason?: RotationReason,
  ): Promise<{ taskId: string; configOptions: ConfigOption[] }> {
    const task = this.deps.liveTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    // A rotation's replacement execution is the *verified target* agent: the
    // same binding agent for a rebuild, or an explicitly rescued agent.
    const agentId = this.deps.bridgeAgentId(bridge);
    const taskCwd = this.deps.resolveTaskCwd(cwd, task.cwd);
    try {
      const info = await stat(taskCwd);
      if (!info.isDirectory()) throw new Error("not a directory");
    } catch {
      throw new InvalidTaskDirectoryError(taskCwd);
    }

    const execution = this.deps.buildMcpServerForExecution(
      taskId,
      agentId,
      "replace",
    );
    const created = await this.deps.createAgentSession(
      bridge,
      taskId,
      taskCwd,
      this.deps.buildNewTaskOptions(execution?.servers),
      execution?.token,
    );

    const retiredBinding = this.deps.store.getCurrentExecutionBinding(taskId);
    try {
      this.deps.store.replaceAgentSession(
        taskId,
        agentId,
        created.sessionId,
        taskCwd,
      );
    } catch (error) {
      bridge.discardUnboundSession?.(created.sessionId);
      this.deps.endCreatingClaim(taskId);
      if (execution?.token)
        this.deps.sessionCapabilities?.revoke(execution.token);
      throw error;
    }

    this.deps.liveTasks.add(taskId);
    this.deps.endCreatingClaim(taskId);
    if (execution?.token) {
      this.deps.sessionCapabilities?.revokeOtherTokens(taskId, execution.token);
    }
    const lease = this.deps.currentLease(taskId);
    // `task` was read before the rotation; a replacement owned by a different
    // agent must reach the restore as the cleared view. The clear runs *before*
    // `sessionMapped`: queued config updates replay there, so replaying after
    // the clear is what guarantees a newer report is not overwritten. Value
    // equality could not prove that — a report that re-selected the old value
    // is still a new fact.
    const configTask = this.rotationConfigTask(
      taskId,
      task,
      retiredBinding,
      agentId,
      lease,
    );
    bridge.sessionMapped?.(created.sessionId, taskId);
    this.deps.promoteCapability(execution?.token, taskId);
    this.retireReplacedExecution(
      taskId,
      retiredBinding,
      created.sessionId,
      agentId,
    );
    this.resetTaskRuntime(taskId, preserveRuntimeState);
    this.commitRotation(
      taskId,
      retiredBinding?.agent_key ?? null,
      reason,
      agentId,
    );

    const configOptions = await this.deps.restoreTaskConfig(
      bridge,
      taskId,
      created.configOptions,
      configTask,
      lease,
    );
    // The new execution reported its own environment; that report is what the
    // task reads for the columns it has no stored choice for.
    this.deps.adoptReportedExecutionConfig(taskId, configOptions, lease);
    return {
      taskId,
      configOptions: this.deps.applyStoredConfigUnderLease(
        taskId,
        configOptions,
        configTask,
        lease,
      ),
    };
  }

  /**
   * The row view the config tail of a rotation must use. A replacement owned
   * by a different agent is a change of execution environment: the values
   * stored for the agent that no longer runs this task are not the new one's
   * defaults, and re-reading them into the restore or the overlay would hand
   * them over.
   */
  private rotationConfigTask(
    taskId: string,
    task: TaskRow,
    retiredBinding: { agent_key: string } | undefined,
    agentId: string,
    lease: ExecutionLease | null,
  ): TaskRow {
    if (retiredBinding === undefined || retiredBinding.agent_key === agentId) {
      return task;
    }
    return this.deps.zeroExecutionConfig(taskId, task, lease);
  }

  /**
   * The synchronous tail of every binding replacement: truncate the old
   * transport and (when the trigger is named) leave a transcript line.
   * `resetTaskRuntime` has already dropped the in-flight prompt state; the
   * unfinished delivery rows point at an execution that no longer exists and
   * are failed. An open account survives the rotation.
   */
  private commitRotation(
    taskId: string,
    fromAgent: string | null,
    reason: RotationReason | undefined,
    toAgent: string,
  ): void {
    this.deps.store.failOutstandingDeliveriesForTaskClear(taskId);
    this.deps.store.updateTaskWorkflowStatus(taskId, "idle");
    if (!reason) return;
    this.deps.store.saveEvent(
      taskId,
      "system_message",
      {
        kind: "agent_rotation",
        title: ROTATION_TITLES[reason],
        body: rotationBody(reason, fromAgent, toAgent),
        reason,
        fromAgent,
        toAgent,
      },
      { from_ref: "system" },
    );
  }

  /**
   * Retire the execution a replacement displaced. Best-effort: it never rolls
   * back the rotation. Identity is the `(agentId, sessionId)` pair, so a
   * same-session replacement is a storage no-op and must not retire the
   * still-authoritative execution.
   */
  private retireReplacedExecution(
    taskId: string,
    retired: { agent_key: string; agent_session_id: string } | undefined,
    replacementSessionId: string,
    replacementAgentId: string,
  ): void {
    if (!retired) return;
    if (isEmptyExecutionSlot(taskId, retired.agent_session_id)) return;
    const moved =
      retired.agent_key !== replacementAgentId ||
      retired.agent_session_id !== replacementSessionId;
    if (!moved) return;
    // The snapshot belongs to the process that produced it. Leaving it on the
    // old agent's adapter would let that agent's later reload broadcast an
    // empty command list for a task it no longer carries.
    this.deps.agents
      .existing(retired.agent_key)
      ?.agentCommandSnapshots.delete(taskId);
    this.deps.retireExecution(
      taskId,
      retired.agent_key,
      retired.agent_session_id,
    );
  }

  /**
   * Reset runtime-only state after replacing a Task's ACP execution.
   * The runtime state ledger is reset to defaults but keeps its seq counter
   * (never hard-deleted): the WebAgent task survives rotation, and clients
   * validate incremental state_patch events against a monotonic server seq.
   */
  resetTaskRuntime(taskId: string, preserveRuntimeState = false): void {
    this.deps.publishedWarmIdentity.delete(taskId);
    this.deps.streamingBuffers.clearTask(taskId);
    // `preserveRuntimeState` preserves the *state* ledger, not authorization:
    // the execution this turn ran on is being replaced, so its turn ends here
    // whether or not the projection is kept.
    this.deps.endTurn(taskId, { sync: false });
    this.deps.obligations.abortTurn(taskId);
    const pendingSubmission = this.deps.pendingPromptSubmissions.get(taskId);
    this.deps.pendingPromptSubmissions.delete(taskId);
    if (pendingSubmission !== undefined) {
      this.deps.cancelledPromptSubmissions.delete(pendingSubmission);
    }
    this.deps.requestBashStop(taskId);
    const adapter = this.deps.agents.existing(
      this.deps.agentsForTask(taskId) ?? "",
    );
    adapter?.agentCommandSnapshots.delete(taskId);
    for (const [requestId, permission] of this.deps.pendingPermissions) {
      if (permission.taskId === taskId) {
        this.deps.pendingPermissions.delete(requestId);
      }
    }
    if (!preserveRuntimeState) this.deps.state.reset(taskId);
  }

  /**
   * Reload one agent's process. With a task id the target is that task's
   * binding agent; without one, only agents that already have a process are
   * reloaded — an ordinary read must never start one.
   */
  async reloadAgent(taskId?: string): Promise<ReloadedAgent[]> {
    if (taskId) {
      // Resolving starts the agent when it is not running; reloading a
      // just-started process is a no-op restart, which keeps `/reload` "make
      // this agent healthy" rather than "start it twice".
      const { agentId } = await this.deps.resolveTaskExecution(taskId);
      return [await this.reloadStartedAgent(agentId)];
    }
    const started = this.deps.agents
      .listExisting()
      .filter((adapter) => adapter.bridge !== null);
    if (started.length === 0) {
      throw new AgentNotReadyError(this.deps.store.rootTaskId);
    }
    const reloaded: ReloadedAgent[] = [];
    for (const adapter of started) {
      reloaded.push(await this.reloadStartedAgent(adapter.agentId));
    }
    return reloaded;
  }

  /**
   * Restart one agent's process through the environment's flight, so a
   * concurrent `resolve` waits for the reload instead of starting a second
   * process beside it.
   */
  private async reloadStartedAgent(agentId: string): Promise<ReloadedAgent> {
    let info: { name: string; version: string } | null = null;
    await this.deps.agents.reload(agentId, async (adapter) => {
      const bridge = adapter.bridge as SessionBridge | null;
      if (!bridge?.restart)
        throw new AgentNotReadyError(this.deps.store.rootTaskId);
      if (bridge.reloading) throw new Error("Already reloading");
      await this.deps.restartBridge(bridge);
      info = bridge.agentInfo ?? null;
    });
    const reported = info as { name: string; version: string } | null;
    return {
      agentId,
      name: reported?.name ?? "unknown",
      version: reported?.version ?? "?",
    };
  }

  setRemoteTaskDeleter(deleter: RemoteTaskDeleter | undefined): void {
    this.remoteTaskDeleter = deleter;
  }

  private closeExternalAccountIfOpen(tId: string, pId: string): void {
    if (this.deleteStoreOptions.hasOpenExternalAccount(tId, pId))
      this.deps.obligations.close(tId);
  }

  private retireDeletedEntries(affected: readonly TaskDelete[]): void {
    for (const entry of affected) {
      this.deps.retireExecution(entry.id, entry.agentId, entry.agentSessionId);
      this.releaseTaskRuntime(entry.id, entry.mode, entry.externalParent);
    }
  }

  private runDeleteFlow<T>(opts: DeleteFlowOptions<T>): Promise<T> {
    return runSynchronizedDelete({
      ...opts,
      store: this.deps.store,
      deleteRemote: this.remoteTaskDeleter,
      acquireLock: (id) => this.acquireTaskTreeMutationLock(id),
      createNotFoundError: (id) => new TaskNotFoundError(id),
      isNotFoundError: (err) => err instanceof TaskNotFoundError,
      createBusyError: (id, path) => new TaskBusyError(id, path),
      getBusyKind: (id) => this.deps.getGateBusyKind(id),
      isOwnCreationClaim: opts.ownCreationClaim
        ? (id) =>
            this.deps.creatingTasks.has(id) && !this.deps.hasOtherWorkClaims(id)
        : undefined,
    });
  }

  /**
   * Exit Root: delete the whole workspace tree and replace Root with a fresh
   * one that is already live and idle, exactly as creating a task leaves a task
   * that is ready when it first becomes visible.
   *
   * It is an ordinary delete of the Root's tree (same lock, same busy gate,
   * same retirement) plus one more task: the replacement Root. The agent the
   * new Root runs on is checked *before* anything is destroyed, because a
   * workspace whose Root cannot start is not usable: refusing then leaves it
   * intact instead of clearing it around a shell.
   */
  async exitRoot(bridge?: SessionBridge) {
    if (bridge) this.deps.attachExecutionBridge(bridge);
    const oldRootId = this.deps.store.rootTaskId;
    const rebuildAgentId = this.rebuildAgentFor(oldRootId);
    const result = await this.runDeleteFlow({
      targetId: oldRootId,
      expectRoot: true,
      preflightExtra: rebuildAgentId
        ? async () => {
            await this.deps.agents
              .resolve(rebuildAgentId)
              .catch((error: unknown) => {
                throw new AgentUnavailableError(
                  rebuildAgentId,
                  `Root's agent ${rebuildAgentId} could not start, so Root cannot be rebuilt: ${errorMessage(error)}`,
                );
              });
          }
        : undefined,
      commit: () => {
        const replaced = this.deps.store.replaceRoot(
          oldRootId,
          this.deleteStoreOptions,
        );
        this.retireDeletedEntries(replaced.affected);
        return replaced;
      },
    });
    await this.rebuildRootExecution();
    return result;
  }

  /**
   * Give the replacement Root a live execution before the exit answers, so the
   * exit owns the wake-up instead of handing it to whatever read comes next: a
   * read that found Root mid-`session/new` would see a busy task the client
   * could not end on its own.
   *
   * Runs after the tree lock is released: `session/new` is unbounded and must
   * never sit inside a lock every mutation of the new tree has to wait for.
   */
  private async rebuildRootExecution(): Promise<void> {
    const rootTaskId = this.deps.store.rootTaskId;
    if (!this.deps.store.getTask(rootTaskId)) return;
    // The claim covers the whole rebuild, not just the ACP call: between them,
    // `/clear` and a second exit would otherwise see an idle task and act on
    // the binding this rebuild is about to replace. Same discipline as every
    // other claim: project it on the way in, re-project on the way out.
    this.deps.rebuildingTasks.add(rootTaskId);
    this.deps.syncBusy(rootTaskId);
    try {
      await this.deps.warmTaskExecution(rootTaskId);
    } catch (error) {
      // The pre-flight passed and the old tree is already gone, so there is
      // nothing left to protect: keep the empty slot and say so, never report a
      // rebuild that did not happen.
      slog.warn("root rebuild failed after the exit committed", {
        taskId: rootTaskId,
        error: errorMessage(error),
      });
    } finally {
      this.deps.rebuildingTasks.delete(rootTaskId);
      if (this.deps.store.getTask(rootTaskId)) this.deps.syncBusy(rootTaskId);
    }
  }

  /**
   * The agent an exit's replacement Root will run on, or null when Root has
   * never been bound (its first prompt attaches one) or its owner left the
   * configuration (an operation rotates it rather than this path).
   */
  private rebuildAgentFor(taskId: string): string | null {
    const agentId =
      this.deps.store.getCurrentExecutionBinding(taskId)?.agent_key;
    if (!agentId || !this.deps.agents.isConfigured(agentId)) return null;
    return agentId;
  }

  /** Delete a task from store and clean up all state (including images).
   *  Descendant tasks are deleted too (direct cascade, no confirmation yet
   *  — a tree UI will add one). Every affected task's ACP execution is
   *  retired explicitly and hard-deleted image directories are removed.
   *  Returns the store's affected list so callers can broadcast
   *  `task_deleted` for each removed task. */
  async deleteTask(
    bridge: SessionBridge | undefined,
    taskId: string,
    opts?: { ownCreationClaim?: boolean; requiredExternalParentHost?: string },
  ) {
    if (bridge) this.deps.attachExecutionBridge(bridge);
    return this.runDeleteFlow({
      targetId: taskId,
      ownCreationClaim: opts?.ownCreationClaim,
      requiredExternalParentHost: opts?.requiredExternalParentHost,
      commit: () => {
        const result = this.deps.store.deleteTask(
          taskId,
          this.deleteStoreOptions,
        );
        this.retireDeletedEntries(result.affected);
        return result;
      },
    });
  }

  /** Drop in-memory state owned by a task that no longer exists. */
  private releaseTaskRuntime(
    id: string,
    mode: "hard" | "soft",
    externalParent?: DeletedExternalParent,
  ): void {
    this.deps.sessionCapabilities?.revokeByTask(id);
    this.deps.publishedWarmIdentity.delete(id);
    this.deps.liveTasks.delete(id);
    this.deps.streamingBuffers.deleteTask(id);
    this.deps.endTurn(id, { sync: false });
    this.deps.pendingWorkRecoveries.delete(id);
    this.deps.lastAgentActivityAt.delete(id);
    // The delivery rows were failed inside the delete transaction; publish
    // their marks only now that it committed. This runs before the purge, so a
    // failed dispatch reports once and closes its account; the purge then
    // reports only an account whose dispatch was already delivered.
    this.deps.store.broadcastDeliveryStatus(
      this.deps.store.failedDeliveryIdsForRecipient(id, "target_deleted"),
    );
    if (externalParent)
      this.closeExternalAccountIfOpen(id, externalParent.remoteTaskId);
    this.deps.obligations.purgeTask(id);
    this.deps.compactingTasks.delete(id);
    this.deps.rotatingTasks.delete(id);
    const pendingSubmission = this.deps.pendingPromptSubmissions.get(id);
    this.deps.pendingPromptSubmissions.delete(id);
    if (pendingSubmission !== undefined) {
      this.deps.cancelledPromptSubmissions.delete(pendingSubmission);
    }
    if (this.deps.runningBashProcs.has(id)) {
      // The task row is gone, so its map entry goes with it; the escalation
      // armed by the stop still holds the process itself.
      this.deps.requestBashStop(id);
      this.deps.runningBashProcs.delete(id);
    }
    this.deps.attachmentLabelCache.delete(id);
    for (const adapter of this.deps.agents.listExisting()) {
      adapter.agentCommandSnapshots.delete(id);
    }
    // Clean pending permissions for this task
    for (const [reqId, perm] of this.deps.pendingPermissions) {
      if (perm.taskId === id) this.deps.pendingPermissions.delete(reqId);
    }
    this.deps.state.delete(id);
    // Drop the generation entry with the task: a stale id must never revive.
    this.deps.authority.clear(id);
    if (mode === "hard") {
      // Tombstoned tasks keep their attachments alive for the share viewer
      // (shared files still resolve via /s/:token/attachments/...). The reap
      // path in share/routes.ts removes them once the last share is gone.
      rm(join(this.deps.dataDir, "tasks", id), {
        recursive: true,
        force: true,
      }).catch(() => {});
    }
  }

  /**
   * Archive through the store's single transaction, then drop the in-memory
   * obligation edge. If the transaction throws, nothing in memory is touched
   * and the task stays attached.
   */
  archiveTask(taskId: string): ArchiveTaskResult | undefined {
    const externalParent = this.deps.store.getExternalParentLink(taskId);
    const result = this.deps.store.archiveTask(taskId, this.deleteStoreOptions);
    if (result?.status === "archived" && result.parentId !== null) {
      if (externalParent) {
        this.closeExternalAccountIfOpen(taskId, externalParent.remote_task_id);
      } else {
        this.deps.obligations.dropEdge(result.parentId, taskId);
      }
    }
    return result;
  }

  unarchiveTask(taskId: string) {
    const res = this.deps.store.unarchiveTask(taskId, this.deleteStoreOptions);
    if (res.status === "unarchived" && res.externalParent)
      this.closeExternalAccountIfOpen(taskId, res.externalParent.remoteTaskId);
    return res;
  }
}
