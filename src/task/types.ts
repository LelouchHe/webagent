import type { McpServer as AcpMcpServer } from "@agentclientprotocol/sdk";
import {
  AgentUnavailableError,
  type AgentEnvironment,
} from "../agent-registry.ts";
import type { AgentBridge } from "../bridge.ts";
import { ExecutionAdapter } from "../execution-adapter.ts";
import type { ExecutionAuthority } from "../execution-authority.ts";
import type {
  ObligationController,
  ObligationNotice,
} from "../obligation-controller.ts";
import type { Store } from "../store/index.ts";
import type { TaskStateManager } from "../task-state.ts";
import type { ConfigOption } from "../types.ts";

export type SessionBridge = Pick<
  AgentBridge,
  "newSession" | "setConfigOption" | "loadSession" | "probeConfigOptions"
> &
  Partial<
    Pick<
      AgentBridge,
      "sessionMapped" | "discardUnboundSession" | "retireExecution"
    >
  > & {
    /** Install the authority that gates execution-scoped events. */
    setExecutionLeaseSource?: AgentBridge["setExecutionLeaseSource"];
    /** False while the agent process is dead or not connected. */
    isAvailable?: AgentBridge["isAvailable"];
    /** Restart this agent's process (agent-scoped reload). */
    restart?: AgentBridge["restart"];
    reloading?: AgentBridge["reloading"];
  };

export type DeliveryBridge = SessionBridge &
  Pick<
    AgentBridge,
    "prompt" | "cancel" | "resolvePermission" | "denyPermission"
  > &
  Partial<Pick<AgentBridge, "promptForText">>;

export function configOptionId(
  configOptions: ConfigOption[],
  logicalId: "model" | "mode" | "thinking",
): string | undefined {
  const selectable = configOptions.filter((option) => "options" in option);
  if (logicalId === "thinking") {
    return (
      selectable.find((option) => option.id === "reasoning_effort")?.id ??
      selectable.find(
        (option) =>
          option.id === "thought_level" || option.category === "thought_level",
      )?.id
    );
  }
  return selectable.find((option) => option.id === logicalId)?.id;
}

/** The task columns a replacement can adopt from a session's own report. */
export type ExecutionConfigColumn = "model" | "mode" | "reasoning_effort";

/**
 * A session's reported execution config, keyed by the task column it belongs
 * to. Logical ids are resolved through that agent's own schema, so
 * `thought_level` and `reasoning_effort` both land on `reasoning_effort`;
 * options the task has no column for are not read.
 */
export function reportedExecutionConfig(
  configOptions: ConfigOption[],
): Partial<Record<ExecutionConfigColumn, string>> {
  const reported: Partial<Record<ExecutionConfigColumn, string>> = {};
  const columns: Array<[ExecutionConfigColumn, "model" | "mode" | "thinking"]> =
    [
      ["model", "model"],
      ["mode", "mode"],
      ["reasoning_effort", "thinking"],
    ];
  for (const [column, logicalId] of columns) {
    const optionId = configOptionId(configOptions, logicalId);
    const option = optionId
      ? configOptions.find((entry) => entry.id === optionId)
      : undefined;
    if (typeof option?.currentValue === "string") {
      reported[column] = option.currentValue;
    }
  }
  return reported;
}

export const ROTATION_TITLES: Record<RotationReason, string> = {
  owner_removed: "Execution moved to a configured agent",
  explicit_clear: "Execution replaced",
  compact: "Context compacted",
};

export function rotationBody(
  reason: RotationReason,
  fromAgent: string | null,
  toAgent: string,
): string {
  switch (reason) {
    case "owner_removed":
      return (
        `The agent that ran this task (${fromAgent ?? "unknown"}) is no longer ` +
        `configured. Its execution was replaced with ${toAgent}; the task, its ` +
        `history and its outstanding work are unchanged.`
      );
    case "compact":
      return (
        "The task's context was compacted: its ACP execution was replaced and a " +
        "handoff summary was saved for the next prompt. The task id, history " +
        "and outstanding work are unchanged."
      );
    case "explicit_clear":
      return (
        "The task's ACP execution was explicitly cleared. Its task id, history " +
        "and outstanding work are unchanged."
      );
  }
}

export class InvalidTaskDirectoryError extends Error {
  constructor(cwd: string) {
    super(`Directory does not exist: ${cwd}`);
    this.name = "InvalidTaskDirectoryError";
  }
}

/**
 * A task cwd must be absolute once HOME is expanded. A relative one would be
 * resolved against whatever directory the service process happens to run in, so
 * the task would start somewhere neither the caller nor the picker named.
 */
export class RelativeTaskDirectoryError extends InvalidTaskDirectoryError {
  constructor(cwd: string) {
    super(cwd);
    this.message = `Directory must be absolute: ${cwd}`;
    this.name = "RelativeTaskDirectoryError";
  }
}

export class TaskNotFoundError extends Error {
  constructor(taskId: string) {
    super(`Task not found: ${taskId}`);
    this.name = "TaskNotFoundError";
  }
}

export class TaskBusyError extends Error {
  readonly taskId: string;
  /** `taskPath` is the task's tree path when the store could resolve one. */
  constructor(taskId: string, taskPath?: string) {
    super(
      `Cancel active work in ${taskPath ?? taskId} before modifying that task`,
    );
    this.name = "TaskBusyError";
    this.taskId = taskId;
  }
}

export class TaskTreeBusyError extends Error {
  constructor(taskId: string) {
    super(`Task tree is busy while modifying ${taskId}`);
    this.name = "TaskTreeBusyError";
  }
}

export class AgentNotReadyError extends Error {
  constructor(taskId: string) {
    super(`Agent is not ready for task ${taskId}`);
    this.name = "AgentNotReadyError";
  }
}

/**
 * A requested `model` / `thinking` value the created session's own schema
 * refused.
 *
 * The message keeps the original `unsupported_config:<id>` /
 * `invalid_config_value:<id>` form, but the fields are the point: callers relay
 * the candidates to whoever chose the value, and the only honest candidates are
 * the ones **this session** reported. The agent-level cache is not a substitute
 * — it can hold a previous session's list, which is exactly the stale answer
 * that would send the caller retrying a value the target never supported.
 */
export class TaskConfigOverrideError extends Error {
  readonly logicalId: "model" | "thinking";
  readonly requestedValue: string;
  /** `unsupported`: this session reported no selectable option for the id. */
  readonly reason: "unsupported" | "invalid";
  /** This session's candidate values, in its own order; empty when unsupported. */
  readonly supportedValues: readonly string[];
  /** This session's current value for the option, when it reported one. */
  readonly currentValue: string | null;

  constructor(input: {
    reason: "unsupported" | "invalid";
    logicalId: "model" | "thinking";
    requestedValue: string;
    supportedValues: readonly string[];
    currentValue: string | null;
  }) {
    super(
      `${input.reason === "unsupported" ? "unsupported_config" : "invalid_config_value"}:${input.logicalId}`,
    );
    this.name = "TaskConfigOverrideError";
    this.reason = input.reason;
    this.logicalId = input.logicalId;
    this.requestedValue = input.requestedValue;
    this.supportedValues = input.supportedValues;
    this.currentValue = input.currentValue;
  }
}

/**
 * Why a task's execution was replaced. Every rotation leaves a transcript line
 * naming its trigger; only the trigger differs.
 */
export type RotationReason = "explicit_clear" | "owner_removed" | "compact";

export type TaskCancelStatus =
  "idle" | "cancelling" | "cancelled" | "superseded";

export interface TaskCancelResult {
  status: TaskCancelStatus;
  workPending: boolean;
}

export interface ConsumeMessageResult {
  taskId: string;
  alreadyConsumed: boolean;
}

/**
 * The services `ObligationController` needs from the task runtime. It is a
 * narrow host interface, not the manager itself, so the controller can be
 * constructed by the server before (or independently of) the manager.
 */
export interface ObligationHost {
  submitObligationReminder(sourceTaskId: string, targetTaskId: string): void;
  emitObligationNotice(notice: ObligationNotice): void;
}

/**
 * Which party opened a turn: a person at that task's own UI, or the runtime / an
 * agent that dispatched work into it. `origin` is a per-turn fact and nothing
 * else: it is assigned by every real submission, it disappears with the turn,
 * and it is never consulted by the permission path in this step.
 */
export type TurnOrigin = "delegated" | "interactive";

/**
 * Why a busy→idle edge happened. It only labels the unfinished-work recovery
 * that edge schedules (and the log line that explains a skipped drain), so it
 * is a closed set of the real call sites rather than a free-form string.
 */
export type RecoveryOrigin = "busy_idle" | "prompt_done" | "error";

/**
 * A task's one open turn, as read back from the turn slot.
 *
 * `kind` names what is running. Only `kind: "agent"` occupies the slot: a bash
 * run is app-local, keeps its own handle in `runningBashProcs`, and never ends
 * an ACP turn or holds the ACP prompt slot. `promptId` is the projection's
 * value (`state.runtime.busy.promptId`) rather than a second copy, so the slot
 * and the wire state cannot disagree.
 */
export interface Turn {
  kind: "agent" | "bash";
  promptId: string | null;
  origin: TurnOrigin;
  /**
   * True when a cancellation asked *this* turn to stop. It is stamped before
   * the transport round trip (the target can finish the turn while `cancel` is
   * still awaiting) and it lives on the turn record, so it disappears with the
   * turn and can never mark the next one.
   */
  cancelRequested: boolean;
  submissionId?: number;
}

/** The metadata half of an open turn, keyed by task like `activePrompts`. */
export interface OpenTurn {
  origin: TurnOrigin;
  submissionId?: number;
  /**
   * A cancellation requested this turn's stop. Kept on the record itself: the
   * same object is held by the submission that is awaiting the turn (see
   * `submitObligationReminder`), so the fact is still readable after `endTurn`
   * drops the map entry, and no consumer can see it for a later turn.
   */
  cancelRequested?: boolean;
}

/**
 * A claimed delivery batch opens a delegated turn only when nothing in it was
 * authored by the user. Classified per batch, never inherited from the turn
 * that ran before it.
 */
export function turnOriginForDeliveryBatch(
  sourceActors: readonly string[],
): TurnOrigin {
  return sourceActors.some((actor) => actor === "user")
    ? "interactive"
    : "delegated";
}

/** A pending permission as an API client sees it (no internal provenance). */
export interface PublicPendingPermission {
  requestId: string;
  toolName: string;
  title: string;
  options: Array<{ optionId: string; label: string; kind?: string }>;
}

export interface TaskExecution {
  agentId: string;
  bridge: DeliveryBridge;
}

export interface SessionCapabilityPort {
  issue(input: {
    taskId: string;
    agentId: string;
    mode: "attach" | "replace" | "restore";
    generation: number | null;
  }): { token: string; servers: AcpMcpServer[] };
  promote(token: string, generation: number): void;
  revoke(token: string): void;
  revokeByTask(taskId: string): void;
  revokeOtherTokens(taskId: string, keepToken: string): void;
}

/**
 * Collaborators injected into one `TaskManager`. The signature is the
 * "shared vs private" boundary: everything here is server-scoped, everything
 * the manager creates itself is task-scoped.
 */
export interface TaskManagerOptions {
  store: Store;
  defaultCwd: string;
  dataDir: string;
  /**
   * Optional session capability port injected by server assembly. When
   * provided, every created/restored task receives a freshly minted capability
   * and its MCP server entry. Lifecycle here is the single source of truth:
   * issue happens before session creation, promote after binding commit, and
   * revoke on failure/rotation/deletion.
   */
  sessionCapabilities?: SessionCapabilityPort;
  /** Shared per-task runtime state ledger (owner of the monotonic `seq`). */
  state: TaskStateManager;
  /** Shared execution write authority (binding facts + generation ledger). */
  authority: ExecutionAuthority;
  /** Where execution environments come from (agent id → started adapter). */
  agents: AgentEnvironment;
  /** Injected obligation state machine; defaults to one bound to this manager. */
  obligations?: ObligationController;
}

/**
 * Single-agent convenience environment for the runtime: one agent, one
 * adapter, and a transport bound by `attachExecutionBridge`. Tests and
 * embedders with exactly one configured agent use this instead of a registry.
 */
export class SingleAgentEnvironment implements AgentEnvironment {
  readonly defaultAgentId: string;
  private readonly adapter: ExecutionAdapter;

  constructor(agentId: string) {
    this.defaultAgentId = agentId;
    this.adapter = new ExecutionAdapter(agentId);
  }

  isConfigured(agentId: string): boolean {
    return agentId === this.defaultAgentId;
  }

  existing(agentId: string): ExecutionAdapter | undefined {
    return agentId === this.defaultAgentId ? this.adapter : undefined;
  }

  listExisting(): ExecutionAdapter[] {
    return [this.adapter];
  }

  adapterFor(agentId: string): ExecutionAdapter {
    if (agentId !== this.defaultAgentId) {
      throw new AgentUnavailableError(agentId, `Unknown agent ${agentId}`);
    }
    return this.adapter;
  }

  async resolve(agentId: string): Promise<ExecutionAdapter> {
    if (agentId !== this.defaultAgentId || !this.adapter.isAvailable()) {
      throw new AgentUnavailableError(agentId);
    }
    return this.adapter;
  }

  async reload(
    agentId: string,
    run: (adapter: ExecutionAdapter) => Promise<void>,
  ): Promise<void> {
    if (agentId !== this.defaultAgentId) {
      throw new AgentUnavailableError(agentId);
    }
    await run(this.adapter);
  }
}
