import type { McpServer as AcpMcpServer } from "@agentclientprotocol/sdk";
import {
  AgentUnavailableError,
  type AgentEnvironment,
} from "../agent-registry.ts";
import {
  leaseOf,
  type ExecutionAuthority,
  type ExecutionLease,
} from "../execution-authority.ts";
import { abbreviateHomePath } from "../home-path.ts";
import { log } from "../log.ts";
import {
  emptyExecutionSlot,
  isEmptyExecutionSlot,
  type Store,
  type TaskRow,
} from "../store/index.ts";
import {
  isTaskExecutionEvent,
  type AgentEvent,
  type ConfigOption,
  type PendingPermission,
} from "../types.ts";
import {
  AgentNotReadyError,
  ROTATION_TITLES,
  TaskNotFoundError,
  rotationBody,
  type DeliveryBridge,
  type RecoveryOrigin,
  type RotationReason,
  type SessionBridge,
  type SessionCapabilityPort,
  type TaskExecution,
} from "./types.ts";

const slog = log.scope("task");

export interface TaskExecutionDeps {
  store: Store;
  defaultCwd: string;
  authority: ExecutionAuthority;
  agents: AgentEnvironment;
  liveTasks: Set<string>;
  creatingTasks: Set<string>;
  restoringTasks: Set<string>;
  sessionCapabilities?: SessionCapabilityPort;
  syncBusy(
    taskId: string,
    promptId?: string | null,
    recoveryOrigin?: RecoveryOrigin,
  ): void;
  resetTaskRuntime(taskId: string, preserveRuntimeState?: boolean): void;
  clearStoredExecutionConfig(taskId: string): void;
  adoptReportedExecutionConfig(
    taskId: string,
    configOptions: ConfigOption[],
    lease: ExecutionLease | null,
  ): void;
  restoreTaskConfig(
    bridge: SessionBridge,
    taskId: string,
    configOptions: ConfigOption[],
    task: Pick<TaskRow, "mode" | "reasoning_effort" | "model">,
    lease?: ExecutionLease | null,
  ): Promise<ConfigOption[]>;
  tryWarmCache(
    bridge: SessionBridge,
    taskId: string,
    task: {
      model: string | null;
      mode: string | null;
      reasoning_effort: string | null;
    },
    configOptions: ConfigOption[],
    lease: ExecutionLease | null,
  ): Promise<void>;
  buildConfigOptions(task: {
    id: string;
    model: string | null;
    mode: string | null;
    reasoning_effort: string | null;
  }): ConfigOption[];
  applyStoredConfig(
    configOptions: ConfigOption[],
    task: {
      model: string | null;
      mode: string | null;
      reasoning_effort: string | null;
    },
  ): ConfigOption[];
  configOptionsFor(agentId: string): ConfigOption[];
  resolveTaskExecution(taskId: string): Promise<TaskExecution>;
  ensureResumed(bridge: SessionBridge, taskId: string): Promise<void>;
}

export class TaskExecutionController {
  private readonly deps: TaskExecutionDeps;
  /** Deduplicates concurrent resume calls for the same task. */
  private readonly pendingResumes = new Map<string, Promise<void>>();
  /**
   * Records the latest empty-slot materialization transition per task so
   * `setConfig` can accept ONLY the lease produced when an empty execution slot
   * materialized under `assertBindingUnmoved`, without ever allowing a real
   * execution replacement through.
   */
  private readonly emptySlotMaterializations = new Map<
    string,
    { fromGeneration: number; lease: ExecutionLease }
  >();

  constructor(deps: TaskExecutionDeps) {
    this.deps = deps;
  }

  /** The agent a task's current execution belongs to, if it has one. */
  agentsForTask(taskId: string): string | undefined {
    return this.deps.store.getBindingAgent(taskId);
  }

  /** The agent a bridge drives. Test bridges may omit the field. */
  bridgeAgentId(bridge: SessionBridge): string {
    return (
      (bridge as { agentId?: string }).agentId ??
      this.deps.agents.defaultAgentId
    );
  }

  /**
   * MCP may connect while ACP task/new or task/load is still pending.
   * Treat those capability-backed tasks as active for that narrow window;
   * they are promoted to live only after persistence/ACP succeeds.
   */
  isMcpSessionActive(taskId: string): boolean {
    return (
      this.deps.liveTasks.has(taskId) ||
      this.deps.creatingTasks.has(taskId) ||
      this.deps.restoringTasks.has(taskId)
    );
  }

  /**
   * Mint a capability for one task and build its MCP server
   * `mcpServers` entry. Returns undefined (no MCP) when the server was not
   * configured with a capability store + base URL, keeping tasks
   * without MCP on the previous empty-mcpServers path.
   */
  buildMcpServerForExecution(
    taskId: string,
    agentId: string,
    mode: "attach" | "replace" | "restore",
  ): { servers: AcpMcpServer[]; token: string } | undefined {
    if (!this.deps.sessionCapabilities) return undefined;
    // A token minted for a session that does not exist yet starts
    // `initializing`: the handshake works, business tools do not. A restore
    // of an existing binding is already authorized, so it starts active.
    return this.deps.sessionCapabilities.issue({
      taskId,
      agentId,
      mode,
      generation:
        mode === "restore"
          ? (this.deps.authority.leaseFor(taskId)?.generation ?? null)
          : null,
    });
  }

  private buildMcpServers(
    taskId: string,
    agentId: string,
    mode: "attach" | "replace" | "restore",
  ): AcpMcpServer[] | undefined {
    return this.buildMcpServerForExecution(taskId, agentId, mode)?.servers;
  }

  /**
   * Promote a replacement execution's token after its binding committed. The
   * token is pinned to that commit's generation, so it cannot ride a later one.
   */
  promoteCapability(token: string | undefined, taskId: string): void {
    if (!token) return;
    const generation = this.deps.authority.leaseFor(taskId)?.generation;
    if (generation === undefined) return;
    this.deps.sessionCapabilities?.promote(token, generation);
  }

  /**
   * newSession options with an optional mcpServers entry only when Task mode
   * is configured — otherwise the previous call shape stays untouched.
   *
   * Creation never asks for session-wide silence. A Task this manager persists
   * is user-visible, so suppressing its creation announcement and suppressing
   * its output are separate decisions (see `announce`).
   */
  buildNewTaskOptions(mcpServers: AcpMcpServer[] | undefined): {
    mcpServers?: AcpMcpServer[];
  } {
    return mcpServers === undefined ? {} : { mcpServers };
  }

  /**
   * Retire one execution through the adapter that owns it. `(agentId,
   * sessionId)` is the identity, so an execution belonging to an agent this
   * process has no adapter for is left alone rather than retired through the
   * wrong process. A missing adapter is not a reason to start one: retirement
   * of an offline agent is best-effort and must never spawn a process.
   */
  retireExecution(
    taskId: string,
    agentId: string | null,
    agentSessionId: string | null,
  ): void {
    if (!agentId || !agentSessionId) return;
    // This task's own empty slot is not an execution; there is nothing to
    // retire. Exact equality: a real session id may share the namespace prefix.
    if (isEmptyExecutionSlot(taskId, agentSessionId)) return;
    const adapter = this.deps.agents.existing(agentId);
    if (!adapter) {
      slog.warn("no adapter for retired execution", {
        agentId,
        agentSessionId,
      });
      return;
    }
    const retired = adapter.retire(agentSessionId);
    if (retired) void retired;
  }

  /**
   * Make `bridge` the transport its own agent's adapter drives. Idempotent;
   * called from every entry point that receives a caller-supplied bridge
   * (tests and embedders) so the adapter and the transport agree.
   */
  attachExecutionBridge<T extends SessionBridge>(bridge: T): string {
    const agentId = this.bridgeAgentId(bridge);
    this.deps.agents.adapterFor(agentId).bindBridge(bridge);
    bridge.setExecutionLeaseSource?.(this.deps.authority);
    return agentId;
  }

  /**
   * True when an agent event may still write.
   *
   * Fail-closed: only agent-level lifecycle events pass without a lease. A
   * task-addressing event must carry a captured lease naming *this* task's
   * current generation; a missing stamp is never inferred as permission from
   * a missing ledger entry, and an unknown or replaced generation is refused.
   */
  acceptsEventLease(event: AgentEvent): boolean {
    if (!isTaskExecutionEvent(event)) return true;
    const lease = leaseOf(event);
    if (!lease) return false;
    if (lease.taskId !== event.taskId) return false;
    return this.deps.authority.accepts(lease);
  }

  /**
   * The current owner of a task when it is no longer in configuration, i.e.
   * when an *implicit* rotation is allowed.
   *
   * A configured agent that simply is not running (binary missing, start
   * failure, temporary disconnect) is still the configured owner and must not
   * be displaced; only its removal from configuration grants the takeover.
   */
  private removedOwnerBinding(
    taskId: string,
  ): { agentId: string; sessionId: string } | null {
    const binding = this.deps.store.getCurrentExecutionBinding(taskId);
    if (!binding) return null;
    if (this.deps.agents.isConfigured(binding.agent_key)) return null;
    return {
      agentId: binding.agent_key,
      sessionId: binding.agent_session_id,
    };
  }

  /**
   * The one owner-change transition: bump the generation, truncate the old
   * transport, keep the debt, and leave a transcript line naming the reason.
   * Both triggers (explicit clear, removed owner) run through here; only the
   * whatever-policy check differs, and that lives with the caller.
   *
   * The replacement execution is materialized lazily (empty session id), so
   * this works while the previous agent process is gone.
   */
  private applyOwnerRotation(
    taskId: string,
    from: { agentId: string; sessionId: string },
    reason: RotationReason,
  ): void {
    const task = this.deps.store.getTaskIncludingDeleted(taskId);
    const toAgent = this.deps.agents.defaultAgentId;
    this.deps.store.replaceAgentSession(
      taskId,
      toAgent,
      emptyExecutionSlot(taskId),
    );
    // The takeover is a change of execution environment even though it does
    // not run through `clearTask`: what the removed agent's tasks stored for
    // model / mode / reasoning does not describe the agent taking over. The
    // binding commit above already advanced the generation, so this write
    // belongs to the new one.
    this.deps.clearStoredExecutionConfig(taskId);
    this.emptySlotMaterializations.delete(taskId);
    this.deps.liveTasks.delete(taskId);
    this.deps.resetTaskRuntime(taskId);
    this.deps.store.failOutstandingDeliveriesForTaskClear(taskId);
    this.deps.agents
      .existing(from.agentId)
      ?.agentCommandSnapshots.delete(taskId);
    this.retireExecution(taskId, from.agentId, from.sessionId);
    if (!task) return;
    const fromLabel = from.agentId;
    const toLabel = toAgent;
    this.deps.store.saveEvent(
      taskId,
      "system_message",
      {
        kind: "agent_rotation",
        title: ROTATION_TITLES[reason],
        body: rotationBody(reason, fromLabel, toLabel),
        reason,
        fromAgent: fromLabel,
        toAgent: toLabel,
      },
      { from_ref: "system" },
    );
  }

  /**
   * A live task read **regardless of which agent owns it**. Internal lifecycle
   * paths work on the task, not on this Store's ownership scope: after an
   * implicit rotation the task is owned by an agent this Store no longer maps,
   * and it must still be resumable, rotatable and deletable. Public reads keep
   * using the agent-scoped Store methods.
   */
  liveTask(taskId: string): TaskRow | undefined {
    const task = this.deps.store.getTaskIncludingDeleted(taskId);
    if (task?.deleted_at !== null) return undefined;
    return task;
  }

  /**
   * A task owned by another *configured* agent belongs to that agent's
   * runtime; a caller that resolved a different execution for it is refused
   * rather than allowed to write through the wrong process.
   */
  assertBindingAgent(taskId: string, agentId: string): void {
    const binding = this.deps.store.getCurrentExecutionBinding(taskId);
    if (!binding) return;
    if (binding.agent_key === agentId) return;
    if (!this.deps.agents.isConfigured(binding.agent_key)) return;
    throw new Error(
      `Task ${taskId.slice(0, 8)} is bound to agent ${binding.agent_key}`,
    );
  }

  /** The lease a replacement execution must initialize under, after commit. */
  currentLease(taskId: string): ExecutionLease | null {
    return this.deps.authority.leaseFor(taskId);
  }

  /** True when `lease` still names the task's current generation. */
  leaseCurrent(lease: ExecutionLease | null): boolean {
    return this.deps.authority.accepts(lease);
  }

  /**
   * The ACP task's creation claim and, with it, the barrier that keeps a task a
   * caller is still building out of everyone else's operations.
   */
  async createAgentSession(
    bridge: SessionBridge,
    taskId: string,
    cwd: string,
    options: { mcpServers?: AcpMcpServer[] },
    capabilityToken?: string,
  ): Promise<{ sessionId: string; configOptions: ConfigOption[] }> {
    this.deps.creatingTasks.add(taskId);
    try {
      return await bridge.newSession(cwd, options);
    } catch (error) {
      this.endCreatingClaim(taskId);
      if (capabilityToken)
        this.deps.sessionCapabilities?.revoke(capabilityToken);
      else this.deps.sessionCapabilities?.revokeByTask(taskId);
      throw error;
    }
  }

  /**
   * Release a creation claim and re-project busy.
   *
   * `creatingTasks` is a busy source in both faces, so a claim dropped without
   * a projection leaves a client that read the task mid-creation looking at a
   * spinner nothing terminates: the ledger only returns to idle on the next
   * `syncBusy`, and no local event is guaranteed to cause one. A background
   * materialization is exactly that shape — the task is already visible, so a
   * read can land in the middle of it. Every release goes through here.
   */
  endCreatingClaim(taskId: string): void {
    if (!this.deps.creatingTasks.delete(taskId)) return;
    // A task deleted while its claim was in flight has no runtime left to
    // correct; `syncBusy` would lazily re-create a stale ledger entry.
    if (!this.deps.store.getTask(taskId)) return;
    this.deps.syncBusy(taskId);
  }

  /**
   * Refuse to commit a materialization over a binding that moved while the ACP
   * session was being created.
   *
   * Identity is the `(agent, session)` pair, so "unmoved" means the same
   * binding row, not merely the same agent. A moved binding means another
   * operation owns the task now — a `/clear` the user already saw finish, a
   * takeover, or a second reset — and committing over it would undo that
   * silently. The session this refused is unbound: it is discarded by the
   * caller, exactly like one that failed to create.
   */
  private assertBindingUnmoved(
    taskId: string,
    startBinding: { agent_key: string; agent_session_id: string } | undefined,
  ): void {
    if (!this.deps.store.getTask(taskId)) {
      throw new Error(`Task removed while its execution was materializing`);
    }
    const current = this.deps.store.getCurrentExecutionBinding(taskId);
    const unmoved =
      startBinding === undefined
        ? current === undefined
        : current?.agent_key === startBinding.agent_key &&
          current.agent_session_id === startBinding.agent_session_id;
    if (!unmoved) {
      throw new Error(`Execution replaced while materializing ${taskId}`);
    }
  }

  /**
   * The execution a task's current binding names, started on demand.
   *
   * This is the ordinary resolution point: a task's execution environment is a
   * property of its binding, never of the caller. A binding whose agent left
   * the configuration is taken over first (an implicit rotation); an unbound
   * task (only Root, between creation and its first use) targets the default
   * agent.
   */
  async resolveTaskExecution(taskId: string): Promise<TaskExecution> {
    if (!this.liveTask(taskId)) throw new TaskNotFoundError(taskId);
    const removedOwner = this.removedOwnerBinding(taskId);
    if (removedOwner) {
      this.applyOwnerRotation(taskId, removedOwner, "owner_removed");
    }
    const binding = this.deps.store.getCurrentExecutionBinding(taskId);
    const agentId = binding?.agent_key ?? this.deps.agents.defaultAgentId;
    // A task that already had a binding when this process started has no
    // generation yet (generations are not persisted). Resolving its execution
    // is what makes it live here, so it adopts one; a never-bound task gets
    // its generation from the attach commit instead.
    if (binding) this.deps.authority.adopt(taskId);
    const adapter = await this.deps.agents.resolve(agentId);
    const bridge = adapter.bridge as DeliveryBridge | null;
    if (!bridge) throw new AgentNotReadyError(taskId);
    bridge.setExecutionLeaseSource?.(this.deps.authority);
    return { agentId, bridge };
  }

  /**
   * The execution a task has right now, without starting anything. Read paths
   * that only need agent metadata use this so they can never spawn a process.
   */
  existingTaskExecution(taskId: string): TaskExecution | null {
    const agentId = this.deps.store.getBindingAgent(taskId);
    if (!agentId) return null;
    const adapter = this.deps.agents.existing(agentId);
    const bridge = adapter?.bridge as DeliveryBridge | null | undefined;
    if (!adapter || !bridge) return null;
    return { agentId, bridge };
  }

  /**
   * The single first-materialization path: resolve the binding agent, then let
   * `ensureResumed` (which shares one promise per task) do the work. Root must
   * never be materialized by a second, undeduplicated entry point.
   */
  async ensureTaskLive(taskId: string): Promise<TaskExecution> {
    const execution = await this.deps.resolveTaskExecution(taskId);
    await this.deps.ensureResumed(execution.bridge, taskId);
    return execution;
  }

  /**
   * Materialize the workspace's first task: the Root anchor. The row is
   * created if this database never had one, and the task's first use either
   * attaches an execution (never bound) or materializes its empty slot.
   */
  async ensureRootLive(): Promise<TaskRow> {
    const root = this.deps.store.ensureRootTask(this.deps.defaultCwd);
    await this.ensureTaskLive(root.id);
    return this.deps.store.getTask(root.id) ?? root;
  }

  /** Agent that unbound tasks and caller-less operations target. */
  get defaultAgentId(): string {
    return this.deps.agents.defaultAgentId;
  }

  /**
   * The default agent's started transport, for operations with no task to
   * derive an agent from (for example a first task). This is the only
   * place a caller-less operation picks an agent, and it picks the configured
   * default rather than anything from the request.
   */
  async resolveDefaultTransport(): Promise<DeliveryBridge> {
    return this.resolveAgentTransport(this.deps.agents.defaultAgentId);
  }

  /** Start (or reuse) one configured agent's transport (explicit rescue). */
  async resolveAgentTransport(agentId: string): Promise<DeliveryBridge> {
    if (!this.deps.agents.isConfigured(agentId)) {
      throw new AgentUnavailableError(
        agentId,
        `Agent ${agentId} is not configured`,
      );
    }
    const adapter = await this.deps.agents.resolve(agentId);
    const bridge = adapter.bridge as DeliveryBridge | null;
    if (!bridge) throw new AgentUnavailableError(agentId);
    return bridge;
  }

  /** True while `agentId` is still part of the configuration. */
  isAgentConfigured(agentId: string): boolean {
    return this.deps.agents.isConfigured(agentId);
  }

  /**
   * True when a pending permission still belongs to its task's current
   * execution. The internal record keeps the source agent and the lease the
   * request arrived under, so an approval that reaches the server after a
   * rotation cannot be written to the replacement execution.
   */
  acceptsPendingPermission(perm: PendingPermission): boolean {
    if (!perm.execution) return false;
    if (!this.deps.authority.accepts(perm.execution.lease)) return false;
    return (
      this.deps.store.getBindingAgent(perm.taskId) === perm.execution.agentId
    );
  }

  /** The transport a pending permission's source event arrived on. */
  permissionTransport(perm: PendingPermission): DeliveryBridge | null {
    if (!perm.execution) return null;
    const adapter = this.deps.agents.existing(perm.execution.agentId);
    return (adapter?.bridge as DeliveryBridge | null) ?? null;
  }

  /** Parent link plus the parent's binding, for activation payloads. */
  parentFields(task: { parent_id: string | null }): {
    parentId: string | null;
    parentAgentId: string | null;
  } {
    const parentId = task.parent_id;
    return {
      parentId,
      parentAgentId:
        parentId === null
          ? null
          : (this.deps.store.getBindingAgent(parentId) ?? null),
    };
  }

  /** Resume a task — returns event to send to the requesting client. */
  async resumeTask(bridge: SessionBridge, taskId: string): Promise<AgentEvent> {
    const agentId = this.attachExecutionBridge(bridge);
    let task = this.liveTask(taskId);
    if (!task) throw new Error("Task not found");

    if (this.deps.liveTasks.has(taskId)) {
      // Task already live — build configOptions with stored overrides
      const configOptions = this.deps.buildConfigOptions(task);
      return {
        type: "task_created",
        taskId,
        agentId: this.deps.store.getBindingAgent(taskId) ?? null,
        cwd: task.cwd,
        cwdDisplay: abbreviateHomePath(task.cwd),
        title: task.title,
        ...this.parentFields(task),
        configOptions,
      };
    }

    // Restore via ACP. An empty execution slot (an exit's replacement Root, or
    // a takeover) names no session: materialize a fresh ACP session instead of
    // trying to load one the agent has never seen.
    const removedOwner = this.removedOwnerBinding(taskId);
    if (removedOwner) {
      this.applyOwnerRotation(taskId, removedOwner, "owner_removed");
      // The takeover cleared the stored execution config; the restore must see
      // that view instead of the values read before the rotation.
      const rotated = this.liveTask(taskId);
      if (!rotated) throw new Error("Task not found");
      task = rotated;
    }
    // A caller that resolved the wrong agent must not load the session under
    // it: the bridge's session view would not map this task anyway, but naming
    // the mismatch here keeps the failure legible.
    this.assertBindingAgent(taskId, agentId);
    const existingBinding = this.deps.store.getCurrentExecutionBinding(taskId);
    const existingSessionId = existingBinding?.agent_session_id;
    // Three distinct Root states, not two: "no binding at all" is the first
    // use of a task that never had an execution (attach), while "a binding
    // holding its own empty slot" is a reset/rotated task (replace). Neither
    // may load a session the agent has never seen.
    //
    // The restore runs under the generation it started with. A rotation that
    // slips in while the ACP call is in flight invalidates every write this
    // continuation would make. A never-bound task has no generation yet, so
    // it must not manufacture one with `adopt`; its initialization runs under
    // the lease the attach commit produces.
    const firstBinding = existingBinding === undefined;
    const startLease = firstBinding ? null : this.deps.authority.adopt(taskId);
    this.deps.restoringTasks.add(taskId);
    try {
      if (
        !existingSessionId ||
        isEmptyExecutionSlot(taskId, existingSessionId)
      ) {
        return await this.materializeRestoredTask(
          bridge,
          taskId,
          task,
          this.bridgeAgentId(bridge),
          { attach: firstBinding, startLease },
        );
      }
      // Mint a fresh capability for the restored task: any token from
      // before a restart is gone with the old process, and the task is
      // still live, so it gets an MCP server entry like a new task does.
      const mcpServers = this.buildMcpServers(
        taskId,
        this.bridgeAgentId(bridge),
        "restore",
      );
      const loaded = await bridge.loadSession(taskId, task.cwd, mcpServers);
      if (!this.leaseCurrent(startLease)) {
        throw new Error(`Execution replaced while restoring ${taskId}`);
      }
      this.deps.liveTasks.add(taskId);
      // Piggyback a cache-warming setConfigOption on the user's own resume
      // when the global cache is empty (typical after bridge.restart). Uses
      // the task's own stored value — idempotent, no side effect. Failure
      // is swallowed: the resume still succeeds and the frontend falls back
      // to snapshot-based mode/model display (see public/js/state.ts).
      await this.deps.tryWarmCache(
        bridge,
        taskId,
        task,
        loaded.configOptions,
        startLease,
      );
      // The loaded response carries the agent's schema. If the warm-up could
      // not learn it another way (no stored value to send, or it failed), keep
      // what the restore just reported so later reads and the background
      // warm-up broadcast can use it. It is the agent's schema, not the task's
      // stored choice, so nothing is written to the task row here.
      if (
        loaded.configOptions.length > 0 &&
        this.deps.configOptionsFor(agentId).length === 0 &&
        this.leaseCurrent(startLease)
      ) {
        this.deps.agents.adapterFor(agentId).cachedConfigOptions =
          loaded.configOptions;
      }
      const configOptions = this.deps.applyStoredConfig(
        loaded.configOptions.length > 0
          ? loaded.configOptions
          : this.deps.configOptionsFor(agentId),
        task,
      );
      if (!this.leaseCurrent(startLease)) {
        throw new Error(`Execution replaced while restoring ${taskId}`);
      }
      slog.info("restored", { taskId: taskId.slice(0, 8) + "…" });
      return {
        type: "task_created",
        taskId,
        agentId,
        cwd: task.cwd,
        cwdDisplay: abbreviateHomePath(task.cwd),
        title: task.title,
        ...this.parentFields(task),
        configOptions,
      };
    } catch (err) {
      // Revoking by task kills the *current* execution's capability. After a
      // rotation that is the replacement's token, which is not this failed
      // restore's to revoke.
      if (this.leaseCurrent(startLease)) {
        this.deps.sessionCapabilities?.revokeByTask(taskId);
      }
      slog.error("restore failed", { error: err });
      throw err;
    } finally {
      this.deps.restoringTasks.delete(taskId);
    }
  }

  /**
   * Materialize an empty execution slot (an exit's replacement Root whose
   * rebuild did not happen, or a takeover). The replacement commits a new binding, so
   * its initialization runs under the *new* lease, not the one the restore
   * started with.
   */
  private async materializeRestoredTask(
    bridge: SessionBridge,
    taskId: string,
    task: TaskRow,
    agentId: string,
    opts: { attach: boolean; startLease: ExecutionLease | null },
  ): Promise<AgentEvent> {
    const execution = this.buildMcpServerForExecution(
      taskId,
      agentId,
      opts.attach ? "attach" : "replace",
    );
    // The binding this materialization is about to commit over. `session/new`
    // can take seconds, and a `/clear`, a takeover or a second reset that lands
    // meanwhile owns the task now: committing over it would silently undo an
    // operation the user already saw finish, and the lease taken afterwards
    // would bless the result.
    const startBinding = this.deps.store.getCurrentExecutionBinding(taskId);
    const created = await this.createAgentSession(
      bridge,
      taskId,
      task.cwd,
      this.buildNewTaskOptions(execution?.servers),
      execution?.token,
    );
    try {
      this.assertBindingUnmoved(taskId, startBinding);
      if (opts.attach) {
        this.deps.store.attachAgentSession(taskId, agentId, created.sessionId);
      } else {
        this.deps.store.replaceAgentSession(
          taskId,
          agentId,
          created.sessionId,
          task.cwd,
        );
      }
    } catch (error) {
      bridge.discardUnboundSession?.(created.sessionId);
      this.endCreatingClaim(taskId);
      if (execution?.token)
        this.deps.sessionCapabilities?.revoke(execution.token);
      throw error;
    }
    this.deps.liveTasks.add(taskId);
    this.endCreatingClaim(taskId);
    if (execution?.token) {
      this.deps.sessionCapabilities?.revokeOtherTokens(taskId, execution.token);
    }
    const lease = this.currentLease(taskId);
    if (!opts.attach && opts.startLease && lease) {
      this.emptySlotMaterializations.set(taskId, {
        fromGeneration: opts.startLease.generation,
        lease,
      });
    } else {
      this.emptySlotMaterializations.delete(taskId);
    }
    bridge.sessionMapped?.(created.sessionId, taskId);
    this.promoteCapability(execution?.token, taskId);
    const configOptions = await this.deps.restoreTaskConfig(
      bridge,
      taskId,
      created.configOptions,
      task,
      lease,
    );
    if (!this.leaseCurrent(lease)) {
      throw new Error(`Execution replaced while restoring ${taskId}`);
    }
    // A materialized owner slot is a replacement, not a task's first
    // execution: when the task stores no execution config of its own, the
    // session's report is what its reads must show.
    if (!opts.attach) {
      this.deps.adoptReportedExecutionConfig(taskId, configOptions, lease);
    }
    return {
      type: "task_created",
      taskId,
      agentId,
      cwd: task.cwd,
      cwdDisplay: abbreviateHomePath(task.cwd),
      title: task.title,
      ...this.parentFields(task),
      configOptions: this.deps.applyStoredConfig(configOptions, task),
    };
  }

  clearEmptySlotMaterialization(taskId: string): void {
    this.emptySlotMaterializations.delete(taskId);
  }

  hasEmptySlotMaterialization(taskId: string): boolean {
    return this.emptySlotMaterializations.has(taskId);
  }

  /**
   * If `capturedLease` was superseded solely by this task's empty-slot
   * materialization under `assertBindingUnmoved`, return the committed lease
   * (only while that committed lease is still current). Any real replacement
   * advances generation past `entry.lease` and returns `null`.
   */
  resolveEmptySlotMaterialization(
    capturedLease: ExecutionLease | null,
  ): ExecutionLease | null {
    if (!capturedLease) return null;
    const entry = this.emptySlotMaterializations.get(capturedLease.taskId);
    if (entry?.fromGeneration !== capturedLease.generation) {
      return null;
    }
    if (!this.deps.authority.accepts(entry.lease)) {
      this.emptySlotMaterializations.delete(capturedLease.taskId);
      return null;
    }
    return entry.lease;
  }

  /**
   * Ensure a task is resumed (live in ACP). Deduplicates concurrent calls.
   * Unlike resumeTask(), this is fire-and-forget safe — callers that only
   * need the task alive (but not the event payload) can await this.
   */
  async ensureResumed(bridge: SessionBridge, taskId: string): Promise<void> {
    if (this.deps.liveTasks.has(taskId)) return;

    const existing = this.pendingResumes.get(taskId);
    if (existing) return existing;

    const p = this.resumeTask(bridge, taskId)
      .then(() => {})
      .finally(() => this.pendingResumes.delete(taskId));
    this.pendingResumes.set(taskId, p);
    return p;
  }
}
