import type { ChildProcess } from "node:child_process";
import type { AgentEnvironment } from "../agent-registry.ts";
import type { LabelMap } from "../attachment-labels.ts";
import type { AgentBridge } from "../bridge.ts";
import {
  ExecutionAuthority,
  type ExecutionLease,
} from "../execution-authority.ts";
import type {
  ObligationController,
  ObligationNotice,
} from "../obligation-controller.ts";
import type { ArchiveTaskResult, Store, TaskRow } from "../store/index.ts";
import {
  StreamingBufferStore,
  type StreamingChunkCoords,
  type StreamingSnapshot,
} from "../streaming-buffers.ts";
import type { RemoteTaskDeleter } from "../task-delete.ts";
import { TaskStateManager } from "../task-state.ts";
import { TaskTreeLock } from "../task-tree-lock.ts";
import type {
  AgentCommand,
  AgentCommandSnapshot,
  AgentEvent,
  ConfigOption,
  PendingPermission,
} from "../types.ts";
import { TaskBashController } from "./bash.ts";
import { TaskConfigWarmController } from "./config-warm.ts";
import { TaskCreateController, type CreateTaskOptions } from "./create.ts";
import {
  TaskDeliveryController,
  createObligationController,
} from "./delivery.ts";
import { TaskExecutionController } from "./execution.ts";
import { TaskLifecycleController } from "./lifecycle.ts";
import { TaskTurnsController, TurnSlotSet } from "./turns.ts";
import {
  SingleAgentEnvironment,
  type ConsumeMessageResult,
  type DeliveryBridge,
  type ObligationHost,
  type OpenTurn,
  type PublicPendingPermission,
  type RecoveryOrigin,
  type SessionBridge,
  type SessionCapabilityPort,
  type TaskCancelResult,
  type TaskExecution,
  type TaskManagerOptions,
  type Turn,
} from "./types.ts";

export {
  BASH_STOP_GRACE_MS,
  BASH_STOP_LIMIT_MS,
  interruptBashProc,
  requestBashStop,
} from "./bash.ts";
export { createObligationController } from "./delivery.ts";
export {
  AgentNotReadyError,
  InvalidTaskDirectoryError,
  RelativeTaskDirectoryError,
  SingleAgentEnvironment,
  TaskBusyError,
  TaskConfigOverrideError,
  TaskNotFoundError,
  TaskTreeBusyError,
  reportedExecutionConfig,
  turnOriginForDeliveryBatch,
  type ConsumeMessageResult,
  type DeliveryBridge,
  type ObligationHost,
  type PublicPendingPermission,
  type RecoveryOrigin,
  type RotationReason,
  type SessionCapabilityPort,
  type TaskCancelResult,
  type TaskCancelStatus,
  type TaskExecution,
  type TaskManagerOptions,
  type Turn,
  type TurnOrigin,
} from "./types.ts";

/**
 * Convenience wiring for the single-agent runtime: everything the server
 * normally injects is created here. Used by tests and by any embedder that has
 * exactly one agent and no need to share the collaborators.
 */
export function createTaskManager(
  store: Store,
  defaultCwd: string,
  dataDir: string,
  sessionCapabilities?: SessionCapabilityPort,
  agentId: string = "test-agent",
): TaskManager {
  return new TaskManager({
    store,
    defaultCwd,
    dataDir,
    sessionCapabilities,
    state: new TaskStateManager(),
    authority: new ExecutionAuthority(),
    agents: new SingleAgentEnvironment(agentId),
  });
}

/**
 * Centralizes all task-related state that was previously scattered
 * across module-level variables in server.ts.
 */
export class TaskManager implements ObligationHost {
  readonly liveTasks = new Set<string>();
  /** Tasks with a minted MCP capability awaiting ACP task/new. */
  readonly creatingTasks = new Set<string>();
  /** Roots whose post-reset rebuild owns the task's binding right now. */
  readonly rebuildingTasks = new Set<string>();
  readonly restoringTasks = new Set<string>();
  private readonly streamingBuffers = new StreamingBufferStore();
  /**
   * Per-turn metadata of the slot. Declared before `activePrompts` because the
   * membership set writes through it.
   */
  private readonly openTurns = new Map<string, OpenTurn>();
  /**
   * The task's open ACP turn(s): at most one per task, by construction.
   *
   * Production code opens and closes turns through `beginAgentTurn` and
   * `endTurn` only. This `Set` is the *membership* half of the slot; the
   * `openTurns` ledger is the metadata half, and the two are kept in step by
   * `TurnSlotSet` so a membership write and its origin cannot disagree.
   */
  readonly activePrompts: Set<string> = new TurnSlotSet(this.openTurns);
  /** One microtask recovery per task while an unfinished-work retry is active. */
  private readonly pendingWorkRecoveries = new Set<string>();
  private readonly collaborationSourceLabels = new Map<string, string>();
  /** Latest qualifying agent-runtime activity per task, epoch ms. */
  private readonly lastAgentActivityAt = new Map<string, number>();
  /**
   * Last warmed identity published per task (`agentId:generation`). Reads and
   * re-reads of one task must not turn a single warm-up into a broadcast
   * storm; a rotation changes the key, so the next warm-up publishes again.
   */
  private readonly publishedWarmIdentity = new Map<string, string>();
  /** Process-local directed-dispatch obligation state machine. */
  private readonly obligations: ObligationController;
  /**
   * Task-scoped collaborators. Injected, not owned: a second `TaskManager`
   * (when the runtime drives more than one agent) must observe the same
   * runtime state ledger, the same obligation records, and the same generation
   * ledger as the first.
   */
  readonly state: TaskStateManager;
  readonly authority: ExecutionAuthority;
  /** Delivery rows currently being claimed/resolved for one target task. */
  readonly drainingCollaborationTasks = new Set<string>();
  /** Tasks undergoing compact summary generation or ACP rotation. */
  readonly compactingTasks = new Set<string>();
  /** Barrier covering the asynchronous ACP replacement itself. */
  readonly rotatingTasks = new Set<string>();
  /**
   * The submission half of the slot: at most one reserved submission per task.
   * Interactive prompts, the collaboration drain, closing reminders, and
   * `/compact` all take it, so none of them can start a turn while another is
   * about to.
   */
  readonly pendingPromptSubmissions = new Map<string, number>();
  readonly cancelledPromptSubmissions = new Set<number>();
  readonly runningBashProcs = new Map<string, ChildProcess>();
  readonly interruptedBashProcs = new WeakSet<ChildProcess>();
  /** Pending permission requests keyed by requestId. */
  readonly pendingPermissions = new Map<string, PendingPermission>();
  /**
   * Per-task attachment label map (CLAUDE.md "Attachment label
   * egress rewrite"). Built lazily from the `attachments` table on
   * first read; invalidated on attachment INSERT and task
   * DELETE. Lookup is cheap (Map.get); rebuild is one SQLite query.
   */
  private readonly attachmentLabelCache = new Map<string, LabelMap>();

  private readonly store: Store;
  private readonly defaultCwd: string;
  /** The execution environment coordinator this runtime resolves through. */
  readonly agents: AgentEnvironment;
  /** Hierarchical lock for task-tree structure mutations. */
  private readonly treeLock = new TaskTreeLock();

  private readonly bash: TaskBashController;
  private readonly turns: TaskTurnsController;
  private readonly configWarm: TaskConfigWarmController;
  private readonly delivery: TaskDeliveryController;
  private readonly create: TaskCreateController;
  private readonly execution: TaskExecutionController;
  private readonly lifecycle: TaskLifecycleController;

  constructor(options: TaskManagerOptions) {
    this.store = options.store;
    this.defaultCwd = options.defaultCwd;
    this.state = options.state;
    this.authority = options.authority;
    this.agents = options.agents;
    this.obligations = options.obligations ?? createObligationController(this);

    const syncBusy: TaskTurnsController["syncBusy"] = (
      taskId,
      promptId,
      recoveryOrigin,
    ) => {
      this.syncBusy(taskId, promptId, recoveryOrigin);
    };
    const ensureResumed = (bridge: SessionBridge, taskId: string) =>
      this.ensureResumed(bridge, taskId);
    const attachExecutionBridge = <T extends SessionBridge>(bridge: T) =>
      this.attachExecutionBridge(bridge);
    const bridgeAgentId = (bridge: SessionBridge) =>
      this.execution.bridgeAgentId(bridge);
    const currentLease = (taskId: string) =>
      this.execution.currentLease(taskId);
    const leaseCurrent = (lease: ExecutionLease | null) =>
      this.execution.leaseCurrent(lease);
    const resolveTaskExecution = (taskId: string) =>
      this.resolveTaskExecution(taskId);
    const getGateBusyKind = (taskId: string) => this.getGateBusyKind(taskId);
    const endTurn: TaskTurnsController["endTurn"] = (taskId, opts) =>
      this.endTurn(taskId, opts);
    const applyStoredConfig: TaskConfigWarmController["applyStoredConfig"] = (
      configOptions,
      task,
    ) => this.applyStoredConfig(configOptions, task);
    const buildMcpServerForExecution: TaskExecutionController["buildMcpServerForExecution"] =
      (taskId, agentId, mode) =>
        this.execution.buildMcpServerForExecution(taskId, agentId, mode);
    const buildNewTaskOptions: TaskExecutionController["buildNewTaskOptions"] =
      (mcpServers) => this.execution.buildNewTaskOptions(mcpServers);
    const createAgentSession: TaskExecutionController["createAgentSession"] = (
      bridge,
      taskId,
      cwd,
      opts,
      capabilityToken,
    ) =>
      this.execution.createAgentSession(
        bridge,
        taskId,
        cwd,
        opts,
        capabilityToken,
      );
    const endCreatingClaim = (taskId: string) => {
      this.execution.endCreatingClaim(taskId);
    };
    const promoteCapability = (token: string | undefined, taskId: string) => {
      this.execution.promoteCapability(token, taskId);
    };
    const restoreTaskConfig: TaskConfigWarmController["restoreTaskConfig"] = (
      bridge,
      taskId,
      configOptions,
      task,
      lease,
    ) =>
      this.configWarm.restoreTaskConfig(
        bridge,
        taskId,
        configOptions,
        task,
        lease,
      );
    const adoptReportedExecutionConfig: TaskConfigWarmController["adoptReportedExecutionConfig"] =
      (taskId, configOptions, lease) => {
        this.configWarm.adoptReportedExecutionConfig(
          taskId,
          configOptions,
          lease,
        );
      };

    this.bash = new TaskBashController({
      runningBashProcs: this.runningBashProcs,
      taskIdsForAgent: (agentId) => this.taskIdsForAgent(agentId),
    });

    this.turns = new TaskTurnsController({
      store: this.store,
      state: this.state,
      obligations: this.obligations,
      streamingBuffers: this.streamingBuffers,
      openTurns: this.openTurns,
      activePrompts: this.activePrompts,
      creatingTasks: this.creatingTasks,
      rebuildingTasks: this.rebuildingTasks,
      restoringTasks: this.restoringTasks,
      pendingPromptSubmissions: this.pendingPromptSubmissions,
      cancelledPromptSubmissions: this.cancelledPromptSubmissions,
      drainingCollaborationTasks: this.drainingCollaborationTasks,
      compactingTasks: this.compactingTasks,
      rotatingTasks: this.rotatingTasks,
      runningBashProcs: this.runningBashProcs,
      interruptedBashProcs: this.interruptedBashProcs,
      pendingPermissions: this.pendingPermissions,
      scheduleUnfinishedWorkRecovery: (taskId, origin) => {
        this.delivery.scheduleUnfinishedWorkRecovery(taskId, origin);
      },
      syncBusy,
    });

    this.configWarm = new TaskConfigWarmController({
      store: this.store,
      authority: this.authority,
      agents: options.agents,
      attachmentLabelCache: this.attachmentLabelCache,
      publishedWarmIdentity: this.publishedWarmIdentity,
      bridgeAgentId,
      leaseCurrent,
      ensureResumed,
    });

    this.delivery = new TaskDeliveryController({
      store: this.store,
      state: this.state,
      agents: options.agents,
      obligations: this.obligations,
      drainingCollaborationTasks: this.drainingCollaborationTasks,
      rotatingTasks: this.rotatingTasks,
      pendingWorkRecoveries: this.pendingWorkRecoveries,
      collaborationSourceLabels: this.collaborationSourceLabels,
      lastAgentActivityAt: this.lastAgentActivityAt,
      attachExecutionBridge,
      bridgeAgentId,
      resolveTaskExecution,
      ensureResumed,
      drainCollaborationDeliveries: (taskId, providedBridge) =>
        this.drainCollaborationDeliveries(taskId, providedBridge),
      getGateBusyKind,
      reservePromptSubmission: (taskId, opts) =>
        this.reservePromptSubmission(taskId, opts),
      ownsPromptReservation: (taskId, submissionId) =>
        this.ownsPromptReservation(taskId, submissionId),
      releasePromptSubmission: (taskId, submissionId, sync) => {
        this.releasePromptSubmission(taskId, submissionId, sync);
      },
      beginAgentTurn: (taskId, opts) => {
        this.beginAgentTurn(taskId, opts);
      },
      endTurn,
      isCurrentPrompt: (taskId, promptId) =>
        this.isCurrentPrompt(taskId, promptId),
      syncBusy,
      currentLease,
      leaseCurrent,
      emitObligationNotice: (notice) => {
        this.emitObligationNotice(notice);
      },
    });

    this.execution = new TaskExecutionController({
      store: this.store,
      defaultCwd: this.defaultCwd,
      authority: this.authority,
      agents: options.agents,
      liveTasks: this.liveTasks,
      creatingTasks: this.creatingTasks,
      restoringTasks: this.restoringTasks,
      sessionCapabilities: options.sessionCapabilities,
      syncBusy,
      resetTaskRuntime: (taskId, preserveRuntimeState) => {
        this.lifecycle.resetTaskRuntime(taskId, preserveRuntimeState);
      },
      clearStoredExecutionConfig: (taskId) => {
        this.configWarm.clearStoredExecutionConfig(taskId);
      },
      adoptReportedExecutionConfig,
      restoreTaskConfig,
      tryWarmCache: (bridge, taskId, task, configOptions, lease) =>
        this.configWarm.tryWarmCache(
          bridge,
          taskId,
          task,
          configOptions,
          lease,
        ),
      buildConfigOptions: (task) => this.configWarm.buildConfigOptions(task),
      applyStoredConfig,
      configOptionsFor: (agentId) => this.configOptionsFor(agentId),
      resolveTaskExecution,
      ensureResumed,
    });

    this.create = new TaskCreateController({
      store: this.store,
      defaultCwd: this.defaultCwd,
      liveTasks: this.liveTasks,
      sessionCapabilities: options.sessionCapabilities,
      attachExecutionBridge,
      bridgeAgentId,
      isAgentConfigured: (agentId) => this.isAgentConfigured(agentId),
      assertBindingAgent: (taskId, agentId) => {
        this.execution.assertBindingAgent(taskId, agentId);
      },
      acquireTaskTreeMutationLock: (taskId) =>
        this.lifecycle.acquireTaskTreeMutationLock(taskId),
      buildMcpServerForExecution,
      buildNewTaskOptions,
      createAgentSession,
      endCreatingClaim,
      currentLease,
      recordConfigOptions: (taskId, configOptions, lease) => {
        this.recordConfigOptions(taskId, configOptions, lease);
      },
      promoteCapability,
      applyStoredConfig,
      getAgentCommands: (taskId) => this.getAgentCommands(taskId),
      parentFields: (task) => this.execution.parentFields(task),
      tryCleanupEmptyTasks: () => {
        this.lifecycle.tryCleanupEmptyTasks();
      },
      deleteTask: (bridge, taskId, opts) =>
        this.deleteTask(bridge, taskId, opts),
      createTask: (bridge, cwd, inheritFromTaskId, source, opts) =>
        this.createTask(bridge, cwd, inheritFromTaskId, source, opts),
    });

    this.lifecycle = new TaskLifecycleController({
      store: this.store,
      dataDir: options.dataDir,
      state: this.state,
      authority: this.authority,
      agents: options.agents,
      obligations: this.obligations,
      streamingBuffers: this.streamingBuffers,
      liveTasks: this.liveTasks,
      creatingTasks: this.creatingTasks,
      rebuildingTasks: this.rebuildingTasks,
      compactingTasks: this.compactingTasks,
      rotatingTasks: this.rotatingTasks,
      activePrompts: this.activePrompts,
      pendingPromptSubmissions: this.pendingPromptSubmissions,
      cancelledPromptSubmissions: this.cancelledPromptSubmissions,
      drainingCollaborationTasks: this.drainingCollaborationTasks,
      runningBashProcs: this.runningBashProcs,
      pendingPermissions: this.pendingPermissions,
      pendingWorkRecoveries: this.pendingWorkRecoveries,
      lastAgentActivityAt: this.lastAgentActivityAt,
      publishedWarmIdentity: this.publishedWarmIdentity,
      attachmentLabelCache: this.attachmentLabelCache,
      treeLock: this.treeLock,
      sessionCapabilities: options.sessionCapabilities,
      attachExecutionBridge,
      bridgeAgentId,
      agentsForTask: (taskId) => this.execution.agentsForTask(taskId),
      liveTask: (taskId) => this.execution.liveTask(taskId),
      resolveTaskCwd: (cwd, fallback) => this.resolveTaskCwd(cwd, fallback),
      buildMcpServerForExecution,
      buildNewTaskOptions,
      createAgentSession,
      endCreatingClaim,
      currentLease,
      promoteCapability,
      retireExecution: (taskId, agentId, agentSessionId) => {
        this.execution.retireExecution(taskId, agentId, agentSessionId);
      },
      clearEmptySlotMaterialization: (taskId) => {
        this.execution.clearEmptySlotMaterialization(taskId);
      },
      zeroExecutionConfig: (taskId, task, lease) =>
        this.configWarm.zeroExecutionConfig(taskId, task, lease),
      restoreTaskConfig,
      adoptReportedExecutionConfig,
      applyStoredConfigUnderLease: (taskId, configOptions, task, lease) =>
        this.configWarm.applyStoredConfigUnderLease(
          taskId,
          configOptions,
          task,
          lease,
        ),
      getGateBusyKind,
      getBusyKindForOwnRotation: (taskId) =>
        this.turns.getBusyKindForOwnRotation(taskId),
      hasOtherWorkClaims: (taskId) => this.turns.hasOtherWorkClaims(taskId),
      endTurn,
      syncBusy,
      syncPendingPermissions: (taskId) => {
        this.syncPendingPermissions(taskId);
      },
      abortObligationTurn: (taskId) => {
        this.abortObligationTurn(taskId);
      },
      requestBashStop: (taskId) => {
        this.requestBashStop(taskId);
      },
      resolveTaskExecution,
      warmTaskExecution: (taskId) => this.warmTaskExecution(taskId),
      restartBridge: (bridge) => bridge.restart!.call(bridge, this),
    });

    // One structural choke point: the Store emits exactly one fact per created
    // message and this observer decides the arming policy, so no creation path
    // can silently bypass it.
    // The Store owns every delivery status write, so one observer covers the
    // drain, archive, clear, deletion, and failure paths for the sender mark.
    this.store.onDeliveryStatusChanged((change) => {
      this.delivery.handleDeliveryStatusChanged(change);
    });
    // Binding facts are applied before any other post-commit side effect: the
    // generation ledger must already name the new generation when the
    // replacement's own initialization starts writing.
    this.store.onBindingsCommitted((changes) => {
      this.authority.applyBindingChanges(changes);
    });
  }

  get cachedConfigOptions(): ConfigOption[] {
    return this.configWarm.cachedConfigOptions;
  }

  set cachedConfigOptions(options: ConfigOption[]) {
    this.configWarm.cachedConfigOptions = options;
  }

  configOptionsFor(agentId: string): ConfigOption[] {
    return this.configWarm.configOptionsFor(agentId);
  }

  configOptionsForTask(taskId: string): ConfigOption[] {
    return this.configWarm.configOptionsForTask(taskId);
  }

  setAgentInfo(
    agentId: string,
    info: { name: string; version: string } | null,
  ): void {
    this.configWarm.setAgentInfo(agentId, info);
  }

  isMcpSessionActive(taskId: string): boolean {
    return this.execution.isMcpSessionActive(taskId);
  }

  hydrate(): void {
    // No per-task title tracking needed after automatic title-service
    // removal; titles persist in the store and are broadcast via
    // task_title_updated on manual rename.
  }

  attachExecutionBridge<T extends SessionBridge>(bridge: T): string {
    return this.execution.attachExecutionBridge(bridge);
  }

  acceptsEventLease(event: AgentEvent): boolean {
    return this.execution.acceptsEventLease(event);
  }

  taskIdsForAgent(agentId: string): string[] {
    return this.lifecycle.taskIdsForAgent(agentId);
  }

  clearAgentRuntime(agentId: string): void {
    this.lifecycle.clearAgentRuntime(agentId);
  }

  clearAgentStreaming(agentId: string): void {
    this.lifecycle.clearAgentStreaming(agentId);
  }

  resolveTaskCwd(cwd: string | undefined, fallback = this.defaultCwd): string {
    return this.create.resolveTaskCwd(cwd, fallback);
  }

  createTask(
    bridge: SessionBridge,
    cwd?: string,
    inheritFromTaskId?: string,
    source: string = "auto",
    opts?: CreateTaskOptions,
  ) {
    return this.create.createTask(bridge, cwd, inheritFromTaskId, source, opts);
  }

  createDeferredRemoteTask(
    ...args: Parameters<TaskCreateController["createDeferredRemoteTask"]>
  ) {
    return this.create.createDeferredRemoteTask(...args);
  }

  clearTask(...args: Parameters<TaskLifecycleController["clearTask"]>) {
    return this.lifecycle.clearTask(...args);
  }

  resolveTaskExecution(taskId: string): Promise<TaskExecution> {
    return this.execution.resolveTaskExecution(taskId);
  }

  existingTaskExecution(taskId: string): TaskExecution | null {
    return this.execution.existingTaskExecution(taskId);
  }

  warmTaskExecution(taskId: string): Promise<void> {
    return this.configWarm.warmTaskExecution(taskId);
  }

  warmTaskInBackground(taskId: string): void {
    this.configWarm.warmTaskInBackground(taskId);
  }

  private publishWarmedRuntime(
    ...args: Parameters<TaskConfigWarmController["publishWarmedRuntime"]>
  ): void {
    this.configWarm.publishWarmedRuntime(...args);
  }

  setRuntimeWarmBroadcast(
    ...args: Parameters<TaskConfigWarmController["setRuntimeWarmBroadcast"]>
  ): void {
    this.configWarm.setRuntimeWarmBroadcast(...args);
  }

  ensureTaskLive(taskId: string): Promise<TaskExecution> {
    return this.execution.ensureTaskLive(taskId);
  }

  ensureRootLive(): Promise<TaskRow> {
    return this.execution.ensureRootLive();
  }

  get defaultAgentId(): string {
    return this.execution.defaultAgentId;
  }

  resolveDefaultTransport(): Promise<DeliveryBridge> {
    return this.execution.resolveDefaultTransport();
  }

  resolveAgentTransport(agentId: string): Promise<DeliveryBridge> {
    return this.execution.resolveAgentTransport(agentId);
  }

  isAgentConfigured(agentId: string): boolean {
    return this.execution.isAgentConfigured(agentId);
  }

  reloadAgent(taskId?: string): Promise<void> {
    return this.lifecycle.reloadAgent(taskId);
  }

  acceptsPendingPermission(perm: PendingPermission): boolean {
    return this.execution.acceptsPendingPermission(perm);
  }

  permissionTransport(perm: PendingPermission): DeliveryBridge | null {
    return this.execution.permissionTransport(perm);
  }

  recordConfigOptions(
    taskId: string,
    configOptions: ConfigOption[],
    lease?: ExecutionLease | null,
  ): void {
    this.configWarm.recordConfigOptions(taskId, configOptions, lease);
  }

  consumeMessage(
    bridge: SessionBridge,
    messageId: string,
    inheritFromTaskId?: string,
  ): Promise<ConsumeMessageResult | null> {
    return this.create.consumeMessage(bridge, messageId, inheritFromTaskId);
  }

  resumeTask(bridge: SessionBridge, taskId: string): Promise<AgentEvent> {
    return this.execution.resumeTask(bridge, taskId);
  }

  ensureResumed(bridge: SessionBridge, taskId: string): Promise<void> {
    return this.execution.ensureResumed(bridge, taskId);
  }

  resolveEmptySlotMaterialization(
    capturedLease: ExecutionLease | null,
  ): ExecutionLease | null {
    return this.execution.resolveEmptySlotMaterialization(capturedLease);
  }

  hasEmptySlotMaterialization(taskId: string): boolean {
    return this.execution.hasEmptySlotMaterialization(taskId);
  }

  applyStoredConfig(
    ...args: Parameters<TaskConfigWarmController["applyStoredConfig"]>
  ): ConfigOption[] {
    return this.configWarm.applyStoredConfig(...args);
  }

  getLabelMap(taskId: string): LabelMap {
    return this.configWarm.getLabelMap(taskId);
  }

  invalidateLabelCache(taskId: string): void {
    this.configWarm.invalidateLabelCache(taskId);
  }

  updateAgentCommands(
    taskId: string,
    commands: AgentCommand[],
    agentId?: string,
  ): AgentCommandSnapshot {
    return this.configWarm.updateAgentCommands(taskId, commands, agentId);
  }

  getAgentCommands(taskId: string): AgentCommandSnapshot {
    return this.configWarm.getAgentCommands(taskId);
  }

  clearAgentCommands(
    agentId?: string,
  ): Array<AgentCommandSnapshot & { taskId: string }> {
    return this.configWarm.clearAgentCommands(agentId);
  }

  setRemoteTaskDeleter(deleter: RemoteTaskDeleter | undefined): void {
    this.lifecycle.setRemoteTaskDeleter(deleter);
  }

  exitRoot(bridge?: SessionBridge) {
    return this.lifecycle.exitRoot(bridge);
  }

  deleteTask(...args: Parameters<TaskLifecycleController["deleteTask"]>) {
    return this.lifecycle.deleteTask(...args);
  }

  getStreamingSnapshot(taskId: string): StreamingSnapshot {
    return this.turns.getStreamingSnapshot(taskId);
  }

  flushBuffers(taskId: string): void {
    this.turns.flushBuffers(taskId);
  }

  flushAssistantBuffer(taskId: string): void {
    this.turns.flushAssistantBuffer(taskId);
  }

  flushThinkingBuffer(taskId: string): void {
    this.turns.flushThinkingBuffer(taskId);
  }

  appendAssistant(taskId: string, text: string): StreamingChunkCoords {
    return this.turns.appendAssistant(taskId, text);
  }

  appendThinking(taskId: string, text: string): StreamingChunkCoords {
    return this.turns.appendThinking(taskId, text);
  }

  getTaskCwd(taskId: string): string {
    return this.store.getTask(taskId)?.cwd ?? this.defaultCwd;
  }

  getBusyKind(taskId: string): "agent" | "bash" | null {
    return this.turns.getBusyKind(taskId);
  }

  getGateBusyKind(taskId: string): "agent" | "bash" | null {
    return this.turns.getGateBusyKind(taskId);
  }

  getTurn(taskId: string): Turn | null {
    return this.turns.getTurn(taskId);
  }

  hasAgentTurn(taskId: string): boolean {
    return this.turns.hasAgentTurn(taskId);
  }

  beginAgentTurn(
    ...args: Parameters<TaskTurnsController["beginAgentTurn"]>
  ): void {
    this.turns.beginAgentTurn(...args);
  }

  endTurn(...args: Parameters<TaskTurnsController["endTurn"]>): boolean {
    return this.turns.endTurn(...args);
  }

  isCurrentPrompt(taskId: string, promptId: string | undefined): boolean {
    return this.turns.isCurrentPrompt(taskId, promptId);
  }

  reservePromptSubmission(
    ...args: Parameters<TaskTurnsController["reservePromptSubmission"]>
  ): number | null {
    return this.turns.reservePromptSubmission(...args);
  }

  ownsPromptReservation(taskId: string, submissionId: number): boolean {
    return this.turns.ownsPromptReservation(taskId, submissionId);
  }

  cancelPendingPromptSubmission(taskId: string): boolean {
    return this.turns.cancelPendingPromptSubmission(taskId);
  }

  cancelTaskExecution(
    taskId: string,
    bridge: Pick<AgentBridge, "cancel"> | null,
    cancelTimeoutMs: number,
  ): Promise<TaskCancelResult> {
    return this.turns.cancelTaskExecution(taskId, bridge, cancelTimeoutMs);
  }

  isPromptSubmissionCancelled(submissionId: number): boolean {
    return this.turns.isPromptSubmissionCancelled(submissionId);
  }

  releasePromptSubmission(
    taskId: string,
    submissionId: number,
    sync = true,
  ): void {
    this.turns.releasePromptSubmission(taskId, submissionId, sync);
  }

  syncBusy(
    taskId: string,
    promptId?: string | null,
    recoveryOrigin: RecoveryOrigin = "busy_idle",
  ): void {
    this.turns.syncBusy(taskId, promptId, recoveryOrigin);
  }

  recoverUnfinishedWork(
    bridge: DeliveryBridge,
    taskId: string,
    origin: RecoveryOrigin,
  ): void {
    this.delivery.recoverUnfinishedWork(bridge, taskId, origin);
  }

  notePromptSubmitted(taskId: string): void {
    this.delivery.notePromptSubmitted(taskId);
  }

  onTargetTurnEnded(taskId: string, opts?: { cancelled?: boolean }): void {
    this.delivery.onTargetTurnEnded(taskId, opts);
  }

  noteAgentActivity(taskId: string): void {
    this.delivery.noteAgentActivity(taskId);
  }

  getExecutionState(taskId: string): "idle" | "agent" | "bash" {
    return this.turns.getExecutionState(taskId);
  }

  getLastAgentActivityAt(taskId: string): string | null {
    return this.delivery.getLastAgentActivityAt(taskId);
  }

  setDeliveryStatusBroadcast(
    ...args: Parameters<TaskDeliveryController["setDeliveryStatusBroadcast"]>
  ): void {
    this.delivery.setDeliveryStatusBroadcast(...args);
  }

  setRemoteChildWakeSource(check: (taskId: string) => boolean): void {
    this.delivery.setRemoteChildWakeSource(check);
  }

  rememberCollaborationSourceLabel(messageId: string, label: string): void {
    this.delivery.rememberCollaborationSourceLabel(messageId, label);
  }

  setTaskCreatedBroadcast(
    ...args: Parameters<TaskCreateController["setTaskCreatedBroadcast"]>
  ): void {
    this.create.setTaskCreatedBroadcast(...args);
  }

  hasOpenObligation(sourceTaskId: string, targetTaskId: string): boolean {
    return this.delivery.hasOpenObligation(sourceTaskId, targetTaskId);
  }

  archiveTask(taskId: string): ArchiveTaskResult | undefined {
    return this.lifecycle.archiveTask(taskId);
  }

  unarchiveTask(taskId: string) {
    return this.lifecycle.unarchiveTask(taskId);
  }

  isTurnRunning(taskId: string, promptId: string): boolean {
    return this.turns.isTurnRunning(taskId, promptId);
  }

  abortObligationTurn(taskId: string): void {
    this.delivery.abortObligationTurn(taskId);
  }

  dispose(): void {
    this.delivery.dispose();
  }

  settleAgentUpdate(
    ...args: Parameters<TaskDeliveryController["settleAgentUpdate"]>
  ) {
    return this.delivery.settleAgentUpdate(...args);
  }

  submitObligationReminder(sourceTaskId: string, targetTaskId: string): void {
    this.delivery.submitObligationReminder(sourceTaskId, targetTaskId);
  }

  emitObligationNotice(notice: ObligationNotice): void {
    this.delivery.emitObligationNotice(notice);
  }

  drainCollaborationDeliveries(
    taskId: string,
    providedBridge?: DeliveryBridge | null,
  ): Promise<boolean> {
    return this.delivery.drainCollaborationDeliveries(taskId, providedBridge);
  }

  private armDelivered(
    ...args: Parameters<TaskDeliveryController["armDelivered"]>
  ): void {
    this.delivery.armDelivered(...args);
  }

  getPendingPermissions(taskId?: string): PublicPendingPermission[] {
    return this.turns.getPendingPermissions(taskId);
  }

  syncPendingPermissions(taskId: string): void {
    this.turns.syncPendingPermissions(taskId);
  }

  requestBashStop(taskId: string): void {
    this.bash.requestBashStop(taskId);
  }

  stopBashProc(taskId: string): Promise<void> {
    return this.bash.stopBashProc(taskId);
  }

  stopBashForAgent(agentId: string): Promise<void> {
    return this.bash.stopBashForAgent(agentId);
  }

  releaseBashProc(
    taskId: string,
    proc: ReturnType<TaskManager["runningBashProcs"]["get"]>,
  ): boolean {
    return this.bash.releaseBashProc(taskId, proc);
  }

  killAllBashProcs(): void {
    this.bash.killAllBashProcs();
  }
}
