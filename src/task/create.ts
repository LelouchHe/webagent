import type { McpServer as AcpMcpServer } from "@agentclientprotocol/sdk";
import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { canonicalCwd } from "../cwd-path.ts";
import type { ExecutionLease } from "../execution-authority.ts";
import { abbreviateHomePath } from "../home-path.ts";
import { log } from "../log.ts";
import {
  MessageNotFoundError,
  type Store,
  type TaskRow,
  type WorkflowStatus,
} from "../store/index.ts";
import { buildTaskCreatedSystemMessage } from "../task-created-message.ts";
import type { TaskTreeLockRelease } from "../task-tree-lock.ts";
import type {
  AgentCommandSnapshot,
  AgentEvent,
  ConfigOption,
} from "../types.ts";
import {
  InvalidTaskDirectoryError,
  RelativeTaskDirectoryError,
  TaskConfigOverrideError,
  TaskNotFoundError,
  configOptionId,
  reportedExecutionConfig,
  type ConsumeMessageResult,
  type SessionBridge,
  type SessionCapabilityPort,
} from "./types.ts";

const slog = log.scope("task");

export interface CreateTaskOptions {
  id?: string;
  parentId?: string | null;
  title?: string;
  model?: string;
  thinking?: string;
  workflowStatus?: WorkflowStatus;
  /**
   * The agent the caller explicitly created this task for. A new task's
   * target is part of the request, so a parent carried by another agent is
   * a declared divergence rather than a write through the wrong process —
   * the one case where the parent-binding guard does not apply. Nothing here
   * rewrites an existing task's binding, and the value must be the transport
   * the caller resolved.
   */
  agentId?: string;
  /**
   * Re-validates the caller right before the task is persisted. An MCP
   * request can sit inside `newSession` for a long time; a rotation during
   * that window must leave no task behind.
   */
  assertCaller?: () => void;
  /**
   * The caller's own create operation. It rides the broadcast so a client
   * whose create response was lost can match the task this event
   * announces; it has no meaning for a creation no client requested.
   */
  clientOpId?: string;
  /**
   * Whether this creation is announced as a new task. Only a creation a
   * caller asked for is: an internal task — the message-consume carrier —
   * belongs to a path that answers its own caller, and an announcement
   * would have a client install it before that answer, leaving it on an
   * empty transcript (the switch sees the task already installed) and
   * keeping a phantom id if the consume transaction then refuses.
   */
  announce?: boolean;
}

export interface TaskCreateDeps {
  store: Store;
  defaultCwd: string;
  liveTasks: Set<string>;
  sessionCapabilities?: SessionCapabilityPort;
  attachExecutionBridge<T extends SessionBridge>(bridge: T): string;
  bridgeAgentId(bridge: SessionBridge): string;
  isAgentConfigured(agentId: string): boolean;
  assertBindingAgent(taskId: string, agentId: string): void;
  acquireTaskTreeMutationLock(taskId: string): Promise<TaskTreeLockRelease>;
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
  recordConfigOptions(
    taskId: string,
    configOptions: ConfigOption[],
    lease?: ExecutionLease | null,
  ): void;
  promoteCapability(token: string | undefined, taskId: string): void;
  applyStoredConfig(
    configOptions: ConfigOption[],
    task: {
      model: string | null;
      mode: string | null;
      reasoning_effort: string | null;
    },
  ): ConfigOption[];
  getAgentCommands(taskId: string): AgentCommandSnapshot;
  parentFields(task: { parent_id: string | null }): {
    parentId: string | null;
    parentAgentId: string | null;
  };
  tryCleanupEmptyTasks(): void;
  deleteTask(
    bridge: SessionBridge | undefined,
    taskId: string,
    opts?: { ownCreationClaim?: boolean; requiredExternalParentHost?: string },
  ): Promise<unknown>;
  createTask(
    bridge: SessionBridge,
    cwd?: string,
    inheritFromTaskId?: string,
    source?: string,
    opts?: CreateTaskOptions,
  ): Promise<{ taskId: string; configOptions: ConfigOption[] }>;
}

export class TaskCreateController {
  private readonly deps: TaskCreateDeps;
  /** Deduplicates concurrent attempts to materialize one inbox message. */
  private readonly pendingMessageConsumes = new Map<
    string,
    Promise<ConsumeMessageResult | null>
  >();
  /**
   * SSE broadcast hook for a task that just became live. Every supported
   * creation that goes through `createTask` announces here; the Root-materialization paths
   * (`ensureRootTask` / `replaceRoot`) are announced by their own callers.
   */
  private taskCreatedBroadcast:
    ((event: Extract<AgentEvent, { type: "task_created" }>) => void) | null =
    null;

  constructor(deps: TaskCreateDeps) {
    this.deps = deps;
  }

  /**
   * Install the SSE broadcast hook for a newly created task. Every creation
   * entry point (HTTP create or agent `task_create`) announces
   * through it, so no caller publishes its own copy.
   */
  setTaskCreatedBroadcast(
    broadcast:
      ((event: Extract<AgentEvent, { type: "task_created" }>) => void) | null,
  ): void {
    this.taskCreatedBroadcast = broadcast;
  }

  /** Default new WebAgent tasks to the reserved Root when it exists. */
  private resolveParentId(parentId?: string | null): string | null {
    return (
      parentId ??
      (this.deps.store.getTaskIncludingDeleted(this.deps.store.rootTaskId)
        ? this.deps.store.rootTaskId
        : null)
    );
  }

  /**
   * The directory a create or a rotation will use: folded the way a shell folds
   * a typed path, and required to be absolute, because a relative cwd would
   * resolve against whatever directory the service process runs in.
   */
  resolveTaskCwd(
    cwd: string | undefined,
    fallback = this.deps.defaultCwd,
  ): string {
    const taskCwd = canonicalCwd(cwd ?? fallback);
    if (!isAbsolute(taskCwd)) throw new RelativeTaskDirectoryError(taskCwd);
    return taskCwd;
  }

  /** Create a new task in both bridge and store, inheriting the source task's config. */
  async createTask(
    bridge: SessionBridge,
    cwd?: string,
    inheritFromTaskId?: string,
    source: string = "auto",
    opts?: CreateTaskOptions,
  ) {
    const agentId = this.deps.attachExecutionBridge(bridge);
    if (opts?.agentId !== undefined && opts.agentId !== agentId) {
      // The declared target and the resolved transport must be the same agent,
      // or the caller's request would be silently satisfied by another one.
      throw new Error(
        `Agent ${opts.agentId} was requested but the transport is ${agentId}`,
      );
    }
    const parentId = this.resolveParentId(opts?.parentId);
    if (parentId) {
      if (!this.deps.store.getParentTask(parentId)) {
        throw new TaskNotFoundError(parentId);
      }
      // A child runs in its parent's execution environment: the caller that
      // chose the parent also chose the agent, so a mismatch is refused rather
      // than silently attached to a foreign agent. The exception is a caller
      // that chose the target agent itself: creating a child does not touch the
      // parent's execution, so that is a choice, not a foreign write.
      if (opts?.agentId === undefined) {
        this.deps.assertBindingAgent(parentId, agentId);
      }
    }
    const result = await this.createTaskImpl(
      bridge,
      cwd,
      inheritFromTaskId,
      source,
      { ...opts, parentId },
    );
    // A task created through the manager announces itself here, not in each
    // caller's route. `createTaskImpl` throws before this point when the task
    // was not persisted, so nothing half-made is announced; the final config
    // values (post-inheritance) travel with it. Root materialization bypasses
    // this method and is announced by `bootstrap` / the Root exit instead.
    // An internal creation opts out: its own path answers the caller, so an
    // announcement would activate a task that answer is about to activate
    // properly (see `announce`).
    if (opts?.announce !== false) {
      this.announceTaskCreated(result, opts?.clientOpId);
    }
    // Empty-task GC touches arbitrary branches, so run it as a short,
    // best-effort Root-exclusive operation after the task mutation is done.
    // If another branch is active, skip this pass and let a later create retry.
    this.deps.tryCleanupEmptyTasks();
    return result;
  }

  /**
   * Persist a remotely requested task without starting ACP. The normal resume
   * path materializes its empty owner slot on first use.
   */
  async createDeferredRemoteTask(input: {
    id?: string;
    agentId: string;
    cwd?: string;
    source: string;
    externalParentId: string;
    remoteHost: string;
    title?: string;
    workflowStatus?: WorkflowStatus;
  }): Promise<{ taskId: string; configOptions: ConfigOption[] }> {
    if (!input.externalParentId.trim()) {
      throw new Error("external_parent_required");
    }
    if (!this.deps.isAgentConfigured(input.agentId)) {
      throw new Error(`Agent ${input.agentId} is not configured`);
    }
    const taskCwd = this.resolveTaskCwd(input.cwd, this.deps.defaultCwd);
    try {
      const info = await stat(taskCwd);
      if (!info.isDirectory()) throw new Error("not a directory");
    } catch {
      throw new InvalidTaskDirectoryError(taskCwd);
    }
    const taskId = input.id ?? randomUUID();
    const creationAnchor = buildTaskCreatedSystemMessage({
      taskId,
      taskTitle: input.title ?? taskId,
      agentId: input.agentId,
      cwd: taskCwd,
      model: null,
      thinking: null,
    }).data;
    this.deps.store.createDeferredRemoteTask({
      id: taskId,
      cwd: taskCwd,
      source: input.source,
      agentId: input.agentId,
      externalParentId: input.externalParentId,
      remoteHost: input.remoteHost,
      title: input.title,
      workflowStatus: input.workflowStatus,
      creationAnchor,
    });
    return { taskId, configOptions: [] };
  }

  /**
   * Publish a freshly persisted task. The envelope is the activation payload
   * `resumeTask` also returns: cwd, parent link, and binding agent let a client
   * install the task without a read, and the config values are the final ones
   * after inheritance and overrides.
   */
  private announceTaskCreated(
    result: { taskId: string; configOptions: ConfigOption[] },
    clientOpId?: string,
  ): void {
    const publish = this.taskCreatedBroadcast;
    if (!publish) return;
    const task = this.deps.store.getTask(result.taskId);
    if (!task) return;
    publish({
      type: "task_created",
      taskId: task.id,
      agentId: this.deps.store.getBindingAgent(task.id) ?? null,
      cwd: task.cwd,
      cwdDisplay: abbreviateHomePath(task.cwd),
      title: task.title,
      ...this.deps.parentFields(task),
      configOptions: result.configOptions,
      agentCommands: this.deps.getAgentCommands(task.id),
      ...(clientOpId ? { clientOpId } : {}),
    });
  }

  private async persistCreatedTask(
    taskId: string,
    taskCwd: string,
    source: string,
    agentId: string,
    agentSessionId: string,
    parentId: string | null,
    metadata: {
      title?: string;
      workflowStatus?: WorkflowStatus;
      assertCaller?: () => void;
    },
  ): Promise<void> {
    const release = parentId
      ? await this.deps.acquireTaskTreeMutationLock(parentId)
      : null;
    try {
      // The parent may have been deleted (an exit included) while this request
      // waited for its lock; a child of a deleted task is not created.
      if (parentId && !this.deps.store.getParentTask(parentId)) {
        throw new TaskNotFoundError(parentId);
      }
      // Second boundary: acquiring the tree lock is an await, so the caller
      // is validated again immediately before the row is written.
      metadata.assertCaller?.();
      this.deps.store.createTask(
        taskId,
        taskCwd,
        source,
        agentId,
        agentSessionId,
        parentId,
        metadata,
      );
    } finally {
      release?.();
    }
  }

  private async inheritTaskConfig(
    bridge: SessionBridge,
    taskId: string,
    configOptions: ConfigOption[],
    sourceTask: Pick<TaskRow, "model" | "reasoning_effort">,
  ): Promise<ConfigOption[]> {
    const inherited: Array<{
      configId: string | undefined;
      value: string | null;
    }> = [
      {
        configId: configOptionId(configOptions, "model"),
        value: sourceTask.model,
      },
      {
        configId: configOptionId(configOptions, "thinking"),
        value: sourceTask.reasoning_effort,
      },
    ];
    let updatedConfigOptions = configOptions;
    for (const { configId, value } of inherited) {
      if (!configId || !value) continue;
      try {
        const next = await bridge.setConfigOption(taskId, configId, value);
        if (next.length > 0) {
          updatedConfigOptions = next;
          this.deps.recordConfigOptions(taskId, next);
        } else {
          this.deps.store.updateTaskConfig(taskId, configId, value);
        }
      } catch {
        // Option may no longer be available; ignore
      }
    }
    return updatedConfigOptions;
  }

  // eslint-disable-next-line complexity -- task creation owns ACP setup, persistence, inheritance, and cleanup.
  private async createTaskImpl(
    bridge: SessionBridge,
    cwd?: string,
    inheritFromTaskId?: string,
    source: string = "auto",
    opts?: {
      id?: string;
      parentId?: string | null;
      title?: string;
      model?: string;
      thinking?: string;
      workflowStatus?: WorkflowStatus;
      agentId?: string;
      assertCaller?: () => void;
    },
  ) {
    const taskCwd = this.resolveTaskCwd(cwd, this.deps.defaultCwd);
    const agentId = this.deps.bridgeAgentId(bridge);
    try {
      const info = await stat(taskCwd);
      if (!info.isDirectory()) throw new Error("not a directory");
    } catch {
      throw new InvalidTaskDirectoryError(taskCwd);
    }

    const effectiveInheritFromId = inheritFromTaskId ?? opts?.parentId ?? null;
    const sourceTask = effectiveInheritFromId
      ? this.deps.store.getTask(effectiveInheritFromId)
      : null;
    // Execution config describes one agent's environment. A child created for a
    // *different* agent than the source starts from that agent's own defaults;
    // only a source whose agent is unknown keeps inheriting, because nothing
    // there proves a difference.
    const sourceAgentId = sourceTask
      ? this.deps.store.getBindingAgent(sourceTask.id)
      : undefined;
    const inheritConfig =
      sourceTask !== null &&
      (sourceAgentId === undefined || sourceAgentId === agentId);
    const taskId = opts?.id ?? randomUUID();
    // Mint the task capability and build its mcpServers entry BEFORE the
    // ACP task exists (the definition is carried in task/new itself),
    // so a capability is only ever issued for a task we are about to
    // create. The failed-persistence path below revokes it again.
    const execution = this.deps.buildMcpServerForExecution(
      taskId,
      agentId,
      "attach",
    );
    const mcpServers = execution?.servers;
    const { sessionId: agentSessionId, configOptions: createdConfigOptions } =
      await this.deps.createAgentSession(
        bridge,
        taskId,
        taskCwd,
        this.deps.buildNewTaskOptions(mcpServers),
        execution?.token,
      );
    let configOptions = createdConfigOptions;
    const parentId = opts?.parentId ?? null;
    try {
      // The caller's authority is re-checked after the ACP await: a rotation
      // that landed meanwhile must not produce a persisted task.
      opts?.assertCaller?.();
      await this.persistCreatedTask(
        taskId,
        taskCwd,
        source,
        agentId,
        agentSessionId,
        parentId,
        {
          title: opts?.title,
          workflowStatus: opts?.workflowStatus,
          assertCaller: opts?.assertCaller,
        },
      );
    } catch (err) {
      slog.warn("ACP task created but local persistence failed", {
        agentSessionId,
        error: err,
      });
      bridge.discardUnboundSession?.(agentSessionId);
      this.deps.endCreatingClaim(taskId);
      if (execution?.token)
        this.deps.sessionCapabilities?.revoke(execution.token);
      throw err;
    }
    try {
      this.deps.liveTasks.add(taskId);
      const lease = this.deps.currentLease(taskId);
      this.deps.recordConfigOptions(taskId, createdConfigOptions, lease);
      bridge.sessionMapped?.(agentSessionId, taskId);
      // The binding committed, so the token this session was created with may
      // now reach business tools.
      this.deps.promoteCapability(execution?.token, taskId);

      // Inherit config options from source task (same execution environment
      // only; see `inheritConfig`).
      if (sourceTask && inheritConfig) {
        configOptions = await this.inheritTaskConfig(
          bridge,
          taskId,
          configOptions,
          sourceTask,
        );
      }
      if (opts?.model || opts?.thinking) {
        try {
          configOptions = await this.applyTaskConfigOverrides(
            bridge,
            taskId,
            configOptions,
            opts.model,
            opts.thinking,
          );
        } catch (error) {
          // The task is live but still carries the creation barrier, and the
          // delete has to happen while that barrier is still standing: the
          // release projects busy→idle, which schedules the unfinished-work
          // recovery, and a recovery that claims this task's prompt slot in the
          // gap makes the delete refuse as busy — leaving a task whose creation
          // failed alive and running. Deleting first also makes the release a
          // no-op projection, because the task is gone by then.
          await this.deps
            .deleteTask(bridge, taskId, {
              ownCreationClaim: true,
            })
            .catch((cleanupError) => {
              slog.warn(
                "failed to clean up task after config override failure",
                {
                  taskId,
                  error: cleanupError,
                },
              );
            });
          this.deps.endCreatingClaim(taskId);
          throw error;
        }
      }

      const task = this.deps.store.getTask(taskId);
      if (!task) throw new Error("task persistence returned no task");
      const finalConfig = this.deps.applyStoredConfig(configOptions, task);
      return {
        taskId: taskId,
        configOptions: finalConfig,
        facts: {
          title: task.title,
          agentId,
          cwd: task.cwd,
          parentId: task.parent_id,
          workflowStatus: task.workflow_status,
          source: task.source,
          model: reportedExecutionConfig(finalConfig).model ?? task.model,
          thinking:
            reportedExecutionConfig(finalConfig).reasoning_effort ??
            task.reasoning_effort,
        },
      };
    } finally {
      this.deps.endCreatingClaim(taskId);
    }
  }

  private async applyTaskConfigOverrides(
    bridge: SessionBridge,
    taskId: string,
    configOptions: ConfigOption[],
    model?: string,
    thinking?: string,
  ): Promise<ConfigOption[]> {
    const requested: Array<{
      logicalId: "model" | "thinking";
      value: string | undefined;
    }> = [
      { logicalId: "model", value: model },
      { logicalId: "thinking", value: thinking },
    ];
    let updated = configOptions;
    for (const { logicalId, value } of requested) {
      if (!value) continue;
      const configId = configOptionId(updated, logicalId);
      const option = configId
        ? updated.find((entry) => entry.id === configId)
        : undefined;
      // The candidates come from the schema this session reported
      // (`createdConfigOptions` and its updates), never from the agent cache:
      // a session that reports nothing would otherwise be described by an
      // earlier session's list.
      const supportedValues =
        option && "options" in option
          ? option.options.map((entry) => entry.value)
          : [];
      const currentValue =
        option && typeof option.currentValue === "string"
          ? option.currentValue
          : null;
      if (!option || !configId || !("options" in option)) {
        throw new TaskConfigOverrideError({
          reason: "unsupported",
          logicalId,
          requestedValue: value,
          supportedValues: [],
          currentValue: null,
        });
      }
      if (!supportedValues.some((candidate) => candidate === value)) {
        throw new TaskConfigOverrideError({
          reason: "invalid",
          logicalId,
          requestedValue: value,
          supportedValues,
          currentValue,
        });
      }
      const next = await bridge.setConfigOption(taskId, configId, value);
      if (next.length > 0) {
        updated = next;
        this.deps.recordConfigOptions(taskId, next);
      } else {
        this.deps.store.updateTaskConfig(taskId, configId, value);
      }
    }
    return updated;
  }

  /**
   * Materialize a pending inbox message as a real ACP-backed task.
   * Returns null when the message is neither pending nor previously consumed.
   */
  consumeMessage(
    bridge: SessionBridge,
    messageId: string,
    inheritFromTaskId?: string,
  ): Promise<ConsumeMessageResult | null> {
    const pending = this.pendingMessageConsumes.get(messageId);
    if (pending) return pending;

    const existing = this.deps.store.findConsumedMessageTask(messageId);
    if (existing) {
      return Promise.resolve({
        taskId: existing,
        alreadyConsumed: true,
      });
    }

    const operation = this.consumePendingMessage(
      bridge,
      messageId,
      inheritFromTaskId,
    ).finally(() => {
      if (this.pendingMessageConsumes.get(messageId) === operation) {
        this.pendingMessageConsumes.delete(messageId);
      }
    });
    this.pendingMessageConsumes.set(messageId, operation);
    return operation;
  }

  private async cleanupCreatedTask(
    bridge: SessionBridge,
    taskId: string,
    messageId: string,
  ): Promise<void> {
    try {
      await this.deps.deleteTask(bridge, taskId);
    } catch (error) {
      // Cleanup is best-effort. A concurrent reset may already have removed
      // the task; never replace the message-consume result with that error.
      slog.warn("failed to clean up temporary message task", {
        messageId,
        taskId,
        error,
      });
    }
  }

  private async consumePendingMessage(
    bridge: SessionBridge,
    messageId: string,
    inheritFromTaskId?: string,
  ): Promise<ConsumeMessageResult | null> {
    const message = this.deps.store.getMessage(messageId);
    if (!message) return null;

    const { taskId } = await this.deps.createTask(
      bridge,
      message.cwd ?? undefined,
      inheritFromTaskId,
      "message",
      // Internal: the consume route answers with this id, and the client
      // switches to it. Announcing it would activate it first, and the switch
      // would then skip the history it needs. It is not silent: the task the
      // user is about to open streams like any other.
      { announce: false },
    );

    try {
      const result = this.deps.store.consumeMessageTx(messageId, taskId);
      if (result.alreadyConsumed) {
        await this.cleanupCreatedTask(bridge, taskId, messageId);
      }
      return result;
    } catch (err) {
      await this.cleanupCreatedTask(bridge, taskId, messageId);
      if (err instanceof MessageNotFoundError) {
        const consumedTaskId =
          this.deps.store.findConsumedMessageTask(messageId);
        return consumedTaskId
          ? { taskId: consumedTaskId, alreadyConsumed: true }
          : null;
      }
      slog.warn("message consume left an unreachable ACP task", {
        messageId,
        taskId,
        error: err,
      });
      throw err;
    }
  }
}
