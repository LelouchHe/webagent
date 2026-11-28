import type { AgentEnvironment } from "../agent-registry.ts";
import { buildLabelMap, type LabelMap } from "../attachment-labels.ts";
import type { ExecutionAdapter } from "../execution-adapter.ts";
import type {
  ExecutionAuthority,
  ExecutionLease,
} from "../execution-authority.ts";
import { log } from "../log.ts";
import { canonicalModelIdentity } from "../model-identity.ts";
import type { Store, TaskRow } from "../store/index.ts";
import type {
  AgentCommand,
  AgentCommandSnapshot,
  ConfigOption,
} from "../types.ts";
import {
  configOptionId,
  reportedExecutionConfig,
  type DeliveryBridge,
  type ExecutionConfigColumn,
  type SessionBridge,
} from "./types.ts";

const slog = log.scope("task");

export interface TaskConfigWarmDeps {
  store: Store;
  authority: ExecutionAuthority;
  agents: AgentEnvironment;
  attachmentLabelCache: Map<string, LabelMap>;
  publishedWarmIdentity: Map<string, string>;
  bridgeAgentId(bridge: SessionBridge): string;
  leaseCurrent(lease: ExecutionLease | null): boolean;
  ensureResumed(bridge: SessionBridge, taskId: string): Promise<void>;
}

export class TaskConfigWarmController {
  private readonly deps: TaskConfigWarmDeps;
  /** Subscriber notification for a completed background warm-up. */
  private runtimeWarmBroadcast:
    | ((event: {
        taskId: string;
        agentId: string;
        configOptions: ConfigOption[];
        agentCommands: AgentCommandSnapshot;
      }) => void)
    | null = null;

  constructor(deps: TaskConfigWarmDeps) {
    this.deps = deps;
  }

  /** Config schema reported by the default agent's live execution. */
  get cachedConfigOptions(): ConfigOption[] {
    return this.configOptionsFor(this.deps.agents.defaultAgentId);
  }

  set cachedConfigOptions(options: ConfigOption[]) {
    this.deps.agents.adapterFor(
      this.deps.agents.defaultAgentId,
    ).cachedConfigOptions = options;
  }

  /** Config schema reported by one agent's live execution. */
  configOptionsFor(agentId: string): ConfigOption[] {
    return this.deps.agents.existing(agentId)?.cachedConfigOptions ?? [];
  }

  /** Config schema the current execution of a task reports. */
  configOptionsForTask(taskId: string): ConfigOption[] {
    const agentId = this.deps.store.getBindingAgent(taskId);
    return agentId ? this.configOptionsFor(agentId) : [];
  }

  agentInfoFor(agentId: string): { name: string; version: string } | null {
    return this.deps.agents.existing(agentId)?.agentInfo ?? null;
  }

  setAgentInfo(
    agentId: string,
    info: { name: string; version: string } | null,
  ): void {
    this.deps.agents.adapterFor(agentId).agentInfo = info;
  }

  /**
   * Drop a task's stored execution config. `model` / `mode` /
   * `reasoning_effort` describe one agent's environment, so an execution
   * replaced by another agent's starts from that agent's own defaults. Callers
   * must have committed the new binding already: these are facts of the new
   * generation, not of the one that was replaced.
   */
  clearStoredExecutionConfig(taskId: string): void {
    this.deps.store.updateTaskConfig(taskId, "model", null);
    this.deps.store.updateTaskConfig(taskId, "mode", null);
    this.deps.store.updateTaskConfig(taskId, "reasoning_effort", null);
  }

  /**
   * Clear the stored execution config inside the replacement generation's
   * fence, and return the row view the rest of the rotation must use. Reading
   * the same stale values back into `restoreTaskConfig` or the read-face
   * overlay would hand the previous agent's choices to the new one.
   *
   * This runs before `bridge.sessionMapped`, i.e. before the transport replays
   * the replacement's queued config updates. Ordering, not value comparison,
   * is what decides ownership: a replay after this point describes the new
   * generation and wins, even when it re-selects the same value the old
   * execution had. `adopt` then sees a non-null column and leaves it alone.
   */
  zeroExecutionConfig<
    T extends Pick<TaskRow, "model" | "mode" | "reasoning_effort">,
  >(taskId: string, task: T, lease: ExecutionLease | null): T {
    if (!this.deps.leaseCurrent(lease)) {
      throw new Error(`Execution replaced while rotating ${taskId}`);
    }
    this.clearStoredExecutionConfig(taskId);
    return { ...task, model: null, mode: null, reasoning_effort: null };
  }

  /**
   * A replacement's self-reported execution config becomes the task's read
   * face for the columns the task still has no value of its own (a cross-agent
   * replacement cleared them). The report is the only honest source: the
   * option list's first entry is a hint, never a default.
   *
   * The row is re-read inside the fence rather than taken from the caller.
   * A `session/new` result is a snapshot of one moment, and this generation may
   * already hold a **newer** report: the transport queues config updates that
   * arrive before the session is mapped and replays them when the binding
   * commits, which happens before this tail runs. Those values are newer than
   * the snapshot, so only still-unknown columns are filled — per column, so one
   * known value cannot freeze the other two as unknown.
   */
  adoptReportedExecutionConfig(
    taskId: string,
    configOptions: ConfigOption[],
    lease: ExecutionLease | null,
  ): void {
    const reported = reportedExecutionConfig(configOptions);
    if (Object.keys(reported).length === 0) return;
    if (!this.deps.leaseCurrent(lease)) {
      throw new Error(`Execution replaced while rotating ${taskId}`);
    }
    const stored = this.deps.store.getTask(taskId);
    if (!stored) return;
    for (const column of Object.keys(reported) as ExecutionConfigColumn[]) {
      if (stored[column] !== null) continue;
      this.deps.store.updateTaskConfig(taskId, column, reported[column]!);
    }
    // The schema this session reported is what later reads of this agent can
    // show. Only an empty cache is filled: a cached schema belongs to a session
    // that already reported, and overwriting it could roll back the same newer
    // report this method just protected in the row.
    const agentId = this.deps.store.getBindingAgent(taskId);
    if (agentId && this.configOptionsFor(agentId).length === 0) {
      this.deps.agents.adapterFor(agentId).cachedConfigOptions = configOptions;
    }
  }

  /**
   * The last read boundary of a rotation: a generation that moved during
   * config replay must not publish stale values.
   *
   * `task` is the cleared pre-replay view that kept the old agent's choices
   * out of `restoreTaskConfig`. The response's read face is the row as it now
   * stands: the replay and `adopt` wrote facts of this generation, so a
   * replayed value must not be reported as the older `session/new` snapshot.
   */
  applyStoredConfigUnderLease(
    taskId: string,
    configOptions: ConfigOption[],
    task: Pick<TaskRow, "id" | "model" | "mode" | "reasoning_effort">,
    lease: ExecutionLease | null,
  ): ConfigOption[] {
    if (!this.deps.leaseCurrent(lease)) {
      throw new Error(`Execution replaced while rotating ${taskId}`);
    }
    const readFace = this.deps.store.getTask(taskId) ?? task;
    return this.applyStoredConfig(configOptions, readFace);
  }

  /** Reapply the stable Task config to a newly created ACP execution. */
  async restoreTaskConfig(
    bridge: SessionBridge,
    taskId: string,
    configOptions: ConfigOption[],
    task: Pick<TaskRow, "mode" | "reasoning_effort" | "model">,
    lease?: ExecutionLease | null,
  ): Promise<ConfigOption[]> {
    const values: Array<{
      id: string | undefined;
      value: string | null;
    }> = [
      { id: configOptionId(configOptions, "mode"), value: task.mode },
      {
        id: configOptionId(configOptions, "thinking"),
        value: task.reasoning_effort,
      },
      { id: configOptionId(configOptions, "model"), value: task.model },
    ];
    let updated = configOptions;
    for (const { id, value } of values) {
      if (!id || !value) continue;
      // Every request is re-authorized: the lease was captured when the
      // rotation started, and this loop outlives several awaits.
      if (lease !== undefined && !this.deps.leaseCurrent(lease)) {
        slog.warn("skipped config restore for a replaced execution", {
          taskId: taskId.slice(0, 8),
        });
        break;
      }
      let next: ConfigOption[];
      try {
        next = await bridge.setConfigOption(taskId, id, value);
      } catch {
        // These values are agent-defined opaque strings (ACP treats choice
        // values as opaque), so the host has no basis to validate or repair
        // one: whether a stored value still exists is the agent's call, and a
        // refusal leaves the session on its own default.
        continue;
      }
      if (next.length === 0) continue;
      updated = next;
      // The response may have arrived after the execution was replaced; it
      // describes that execution, not the task's current one.
      if (lease !== undefined && !this.deps.leaseCurrent(lease)) {
        slog.warn("discarded a replaced execution's config response", {
          taskId: taskId.slice(0, 8),
        });
        break;
      }
      this.deps.agents.adapterFor(
        this.deps.store.getBindingAgent(taskId) ??
          this.deps.bridgeAgentId(bridge),
      ).cachedConfigOptions = next;
    }
    return updated;
  }

  /**
   * Cache the ACP config schema and persist this task's current values. An
   * execution-scoped caller passes the lease it captured: a stale one writes
   * neither the cache nor the task row.
   */
  recordConfigOptions(
    taskId: string,
    configOptions: ConfigOption[],
    lease?: ExecutionLease | null,
  ): void {
    if (lease !== undefined && !this.deps.leaseCurrent(lease)) return;
    if (configOptions.length === 0) return;
    const agentId = this.deps.store.getBindingAgent(taskId);
    if (agentId) {
      this.deps.agents.adapterFor(agentId).cachedConfigOptions = configOptions;
    }
    for (const option of configOptions) {
      if (typeof option.currentValue === "string") {
        this.deps.store.updateTaskConfig(
          taskId,
          option.id,
          option.currentValue,
        );
      }
    }
  }

  /**
   * When cachedConfigOptions is empty, use the task's own stored config
   * value to trigger a setConfigOption. The agent's response carries the
   * full ConfigOption[] schema (options lists + in-memory currentValues),
   * which we cache. Writes **only** the global cache, never the task's
   * DB row — setConfigOption's currentValue for unrelated keys is the
   * agent's in-memory default, not the user's preference.
   *
   * Key priority mode > thinking aliases > model:
   *   - mode is a small stable enum, rewriting current value is idempotent.
   *   - ACP agents use both reasoning_effort and thought_level for thinking.
   *   - model has the highest schema-drift risk (agent upgrades drop values).
   */
  async tryWarmCache(
    bridge: SessionBridge,
    taskId: string,
    task: {
      model: string | null;
      mode: string | null;
      reasoning_effort: string | null;
    },
    configOptions: ConfigOption[],
    lease: ExecutionLease | null,
  ): Promise<void> {
    const agentId = this.deps.bridgeAgentId(bridge);
    const cached = this.configOptionsFor(agentId);
    if (cached.length > 0) return;
    const candidates: Array<{ id: string; value: string }> = [];
    const modeId = configOptionId(configOptions, "mode");
    const thinkingId = configOptionId(configOptions, "thinking");
    const modelId = configOptionId(configOptions, "model");
    if (modeId && task.mode) candidates.push({ id: modeId, value: task.mode });
    if (thinkingId && task.reasoning_effort) {
      candidates.push({ id: thinkingId, value: task.reasoning_effort });
    }
    if (modelId && task.model)
      candidates.push({ id: modelId, value: task.model });
    if (candidates.length === 0) return;

    let lastError: unknown = null;
    for (const candidate of candidates) {
      // A candidate request is only sent while the restore still owns the
      // execution it was started for.
      if (!this.deps.leaseCurrent(lease)) {
        slog.warn("stopped cache warming for a replaced execution", {
          taskId: taskId.slice(0, 8),
        });
        return;
      }
      try {
        const opts = await bridge.setConfigOption(
          taskId,
          candidate.id,
          candidate.value,
        );
        if (opts.length > 0) {
          // Never cache a response that outlived its execution: it describes
          // the replaced session, not the task's current one.
          if (!this.deps.leaseCurrent(lease)) {
            slog.warn("discarded a replaced execution's cache response", {
              taskId: taskId.slice(0, 8),
            });
            return;
          }
          this.deps.agents.adapterFor(agentId).cachedConfigOptions = opts;
          slog.info("warmed cache on resume", { options: opts.length });
          return;
        }
      } catch (err) {
        lastError = err;
      }
    }

    if (lastError) {
      slog.warn("cache warming failed", {
        taskId: taskId.slice(0, 8) + "…",
        error: lastError,
      });
    }
  }

  /** Build configOptions from cache, overriding currentValue with stored task values. */
  buildConfigOptions(task: {
    id: string;
    model: string | null;
    mode: string | null;
    reasoning_effort: string | null;
  }): ConfigOption[] {
    const agentId =
      this.deps.store.getBindingAgent(task.id) ??
      this.deps.agents.defaultAgentId;
    return this.applyStoredConfig(this.configOptionsFor(agentId), task);
  }

  /**
   * Overlay a task's stored choices onto the agent's reported schema.
   *
   * A null column leaves the agent's own `currentValue` in place. That is not a
   * fallback: these are agent-defined opaque strings, so "what this agent
   * reports" is the only truthful value when the task stored none.
   */
  applyStoredConfig(
    configOptions: ConfigOption[],
    task: {
      model: string | null;
      mode: string | null;
      reasoning_effort: string | null;
    },
  ): ConfigOption[] {
    const model = task.model ? canonicalModelIdentity(task.model) : task.model;
    if (!configOptions.length) return configOptions;
    const stored: Record<string, string | null> = {
      model,
      mode: task.mode,
      reasoning_effort: task.reasoning_effort,
      thought_level: task.reasoning_effort,
    };
    return configOptions.map((opt) => {
      const override =
        opt.category === "model" || opt.id === "model"
          ? model
          : opt.category === "thought_level"
            ? task.reasoning_effort
            : stored[opt.id];
      if (override && "options" in opt) {
        return { ...opt, currentValue: override };
      }
      return opt;
    });
  }

  /**
   * Publish a completed warm-up to that task's subscribers.
   *
   * The read already answered with whatever was known, so this is the only
   * way a cold client learns the schema and commands. It must not describe the
   * wrong execution: the task has to still exist, still bind the agent the
   * warm-up started under, and still accept that generation.
   */
  publishWarmedRuntime(
    taskId: string,
    agentId: string,
    generation: number,
  ): void {
    const publish = this.runtimeWarmBroadcast;
    if (!publish) return;
    const task = this.deps.store.getTask(taskId);
    if (!task) return;
    if (this.deps.store.getBindingAgent(taskId) !== agentId) return;
    if (!this.deps.authority.accepts({ taskId, generation })) return;
    const identity = `${agentId}:${generation}`;
    if (this.deps.publishedWarmIdentity.get(taskId) === identity) return;
    this.deps.publishedWarmIdentity.set(taskId, identity);
    publish({
      taskId,
      agentId,
      configOptions: this.applyStoredConfig(
        this.configOptionsFor(agentId),
        task,
      ),
      agentCommands: this.getAgentCommands(taskId),
    });
  }

  /**
   * Warm a task's execution without deciding anything about its binding.
   *
   * A read may pay for a restore so the client gets config and commands, but
   * it must not rotate: a task whose binding agent left the configuration
   * keeps that binding until an operation that actually executes asks for it.
   */
  async warmTaskExecution(taskId: string): Promise<void> {
    const binding = this.deps.store.getCurrentExecutionBinding(taskId);
    const agentId = binding?.agent_key;
    if (!agentId || !this.deps.agents.isConfigured(agentId)) return;
    const adapter = await this.deps.agents.resolve(agentId);
    const bridge = adapter.bridge as DeliveryBridge | null;
    if (!bridge) return;
    await this.deps.ensureResumed(bridge, taskId);
  }

  /**
   * Start a warm-up without blocking the read that asked for it, and publish
   * what it learned when it finishes. Reads return immediately; a cold client
   * is filled in by `task_runtime_warmed` instead of by waiting.
   *
   * Deduplicated through `ensureResumed` (one resume per task), silent when the
   * warm-up fails, and identity-checked before publishing.
   */
  warmTaskInBackground(taskId: string): void {
    const binding = this.deps.store.getCurrentExecutionBinding(taskId);
    const agentId = binding?.agent_key;
    if (!agentId || !this.deps.agents.isConfigured(agentId)) return;
    // Generations are not persisted, so a task that was bound before this
    // process started has no entry yet. Adopting it is the same restart case
    // the restore path handles; without it a cold read could never warm.
    const generation = this.deps.authority.adopt(taskId).generation;
    void this.warmTaskExecution(taskId).then(
      () => {
        this.publishWarmedRuntime(taskId, agentId, generation);
      },
      () => {
        // The read already returned; a failed warm-up is not a read failure.
      },
    );
  }

  /** Install the subscriber notification used by `warmTaskInBackground`. */
  setRuntimeWarmBroadcast(
    broadcast:
      | ((event: {
          taskId: string;
          agentId: string;
          configOptions: ConfigOption[];
          agentCommands: AgentCommandSnapshot;
        }) => void)
      | null,
  ): void {
    this.runtimeWarmBroadcast = broadcast;
  }

  /**
   * Lazy-build and return the attachment label map for a task.
   * Used by both egress chokepoints (SSE broadcast + replay helper)
   * to translate uuid paths into `<name> [#<id4>]` labels.
   *
   * Cached; call `invalidateLabelCache(sid)` after any attachments
   * INSERT/DELETE to force rebuild. Restart-safe: empty on cold
   * start, rebuilt on first egress per task.
   */
  getLabelMap(taskId: string): LabelMap {
    const hit = this.deps.attachmentLabelCache.get(taskId);
    if (hit) return hit;
    const map = buildLabelMap(this.deps.store.listAttachmentLabels(taskId));
    this.deps.attachmentLabelCache.set(taskId, map);
    return map;
  }

  /** Invalidate label cache for a task (call after attachment write). */
  invalidateLabelCache(taskId: string): void {
    this.deps.attachmentLabelCache.delete(taskId);
  }

  /**
   * Command snapshots are agent process state, so they land on the adapter of
   * the agent that reported them. `agentId` is the reporting transport;
   * omitting it falls back to the task's binding agent.
   */
  updateAgentCommands(
    taskId: string,
    commands: AgentCommand[],
    agentId?: string,
  ): AgentCommandSnapshot {
    const target =
      agentId ??
      this.deps.store.getBindingAgent(taskId) ??
      this.deps.agents.defaultAgentId;
    const adapter = this.deps.agents.adapterFor(target);
    const current = adapter.agentCommandSnapshots.get(taskId);
    const snapshot = {
      epoch: adapter.agentCommandEpoch,
      revision: (current?.revision ?? 0) + 1,
      commands: commands.map((command) => ({
        ...command,
        ...(command.input ? { input: { ...command.input } } : {}),
      })),
    };
    adapter.agentCommandSnapshots.set(taskId, snapshot);
    return snapshot;
  }

  getAgentCommands(taskId: string): AgentCommandSnapshot {
    const agentId =
      this.deps.store.getBindingAgent(taskId) ??
      this.deps.agents.defaultAgentId;
    const adapter = this.deps.agents.existing(agentId);
    return (
      adapter?.agentCommandSnapshots.get(taskId) ?? {
        epoch: adapter?.agentCommandEpoch ?? "",
        revision: 0,
        commands: [],
      }
    );
  }

  /** Clear command snapshots for one agent's tasks (or every started agent). */
  clearAgentCommands(
    agentId?: string,
  ): Array<AgentCommandSnapshot & { taskId: string }> {
    const adapters = agentId
      ? [this.deps.agents.existing(agentId)].filter(
          (adapter): adapter is ExecutionAdapter => adapter !== undefined,
        )
      : this.deps.agents.listExisting();
    const cleared: Array<AgentCommandSnapshot & { taskId: string }> = [];
    for (const adapter of adapters) {
      for (const [taskId, current] of adapter.agentCommandSnapshots) {
        // A snapshot left over from before a rotation belongs to the old
        // agent; announcing it now would tell a client watching the new agent
        // that its commands vanished.
        const bound = this.deps.store.getBindingAgent(taskId);
        if (bound !== undefined && bound !== adapter.agentId) {
          adapter.agentCommandSnapshots.delete(taskId);
          continue;
        }
        const snapshot: AgentCommandSnapshot = {
          epoch: adapter.agentCommandEpoch,
          revision: current.revision + 1,
          commands: [],
        };
        adapter.agentCommandSnapshots.set(taskId, snapshot);
        cleared.push({
          taskId,
          ...snapshot,
        });
      }
    }
    return cleared;
  }
}
