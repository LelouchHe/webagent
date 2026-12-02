import { isAbsolute, resolve } from "node:path";
import { AgentUnavailableError } from "../../agent-registry.ts";
import { assertAgentCallerGeneration } from "../../execution-authority.ts";
import type { PushService } from "../../push-service.ts";
import type { Store, TaskRow } from "../../store/index.ts";
import { collaborationRelation } from "../../task-collaboration.ts";
import {
  TaskConfigOverrideError,
  type DeliveryBridge,
  type TaskManager,
} from "../../task/index.ts";
import { expandHomePath, abbreviateHomePath } from "../../home-path.ts";
import { errorMessage, type AgentEvent } from "../../types.ts";
import { isoFromMillis, isoFromMillisOrNull } from "../../shared/time.ts";
import type {
  AgentCaller,
  ArchiveResult,
  BashBodyReadResult,
  BootstrapResult,
  Caller,
  CancelBashResult,
  ClearBodyReadResult,
  ClearResult,
  CompactBodyReadResult,
  CompactResult,
  DeleteTaskResult,
  GetTaskDetailResult,
  GetTaskEventsInput,
  GetTaskEventsResult,
  GetTaskSnapshotResult,
  GetTaskStatusResult,
  PermissionResponseBodyReadResult,
  PublicPendingPermission,
  RespondPermissionResult,
  RestTaskListInput,
  SendCollaborationMessageInput,
  SendCollaborationMessageResult,
  SetConfigBodyReadResult,
  SetConfigResult,
  SetTitleBodyReadResult,
  SetTitleResult,
  StartBashResult,
  SubmitPromptOptions,
  TaskCancelOutcome,
  TaskQueryInput,
  TaskQueryResult,
  TaskListEntry,
  TaskListItem,
  TaskReadInput,
  TaskReadResult,
  TaskCreateInput,
  TaskCreateResult,
  TaskSendResult,
  UnarchiveResult,
  UserCaller,
} from "../../api/index.ts";
import {
  TaskAgentNotConfiguredError,
  TaskAgentStartError,
  TaskCreateConflictError,
  TaskCreateDeletedError,
  TaskCreateInputError,
  TaskCreateConfigError,
  TaskHistoryError,
} from "../../api/index.ts";
import type {
  LocalTaskRelationFact,
  SendLabels,
  TaskHistoryHostCommand,
  TaskUpdateHostCommand,
} from "../api.ts";
import { opIdentity, TASK_CREATE_NAMESPACE } from "../../op-identity.ts";
import {
  buildTaskHistoryQuery,
  buildTaskHistoryRead,
  normalizeTaskHistoryRange,
  uniqueTaskHistorySeqs,
} from "../../task-history.ts";
import { createLocalTaskBash } from "./task-bash.ts";
import { createLocalTaskCompact } from "./task-compact.ts";
import { createLocalTaskLifecycle } from "./task-lifecycle.ts";
import { createLocalTaskPermissions } from "./task-permissions.ts";
import { createLocalTaskPrompt } from "./task-prompt.ts";
import { createLocalTaskReads } from "./task-reads.ts";
import { createLocalTaskWrites } from "./task-writes.ts";

export interface LocalTaskHost {
  readonly executionAvailable: boolean;
  assertAgentCaller(principal: AgentCaller): void;
  broadcastConfigUpdate(
    event: Extract<AgentEvent, { type: "config_option_update" }>,
  ): void;
  list(principal: AgentCaller): Promise<TaskListItem[]>;
  query(
    command: TaskHistoryHostCommand<TaskQueryInput>,
  ): Promise<TaskQueryResult>;
  read(command: TaskHistoryHostCommand<TaskReadInput>): Promise<TaskReadResult>;
  listRestTasks(input: RestTaskListInput): TaskListEntry[];
  getStatus(caller: UserCaller, input: { taskId: string }): GetTaskStatusResult;
  getDetail(
    caller: UserCaller,
    input: { taskId: string; warm: boolean },
  ): GetTaskDetailResult;
  getSnapshot(input: { taskId: string; warm: boolean }): GetTaskSnapshotResult;
  getEvents(caller: UserCaller, input: GetTaskEventsInput): GetTaskEventsResult;
  listPermissions(taskId: string): PublicPendingPermission[];
  setTitle(
    taskId: string,
    readInput: () => Promise<SetTitleBodyReadResult>,
  ): Promise<SetTitleResult>;
  startBash(
    taskId: string,
    readInput: () => Promise<BashBodyReadResult>,
  ): Promise<StartBashResult>;
  cancelBash(taskId: string): CancelBashResult;
  clear(
    taskId: string,
    readInput: () => Promise<ClearBodyReadResult>,
  ): Promise<ClearResult>;
  bootstrap(): Promise<BootstrapResult>;
  submitPrompt(options: SubmitPromptOptions): Promise<void>;
  compact(
    taskId: string,
    readInput: () => Promise<CompactBodyReadResult>,
    onAccepted: () => void,
  ): Promise<CompactResult>;
  setConfig(
    taskId: string,
    configId: string,
    readInput: () => Promise<SetConfigBodyReadResult>,
  ): Promise<SetConfigResult>;
  respondPermission(
    taskId: string,
    requestId: string,
    readInput: () => Promise<PermissionResponseBodyReadResult>,
  ): Promise<RespondPermissionResult>;
  archive(taskId: string): ArchiveResult;
  unarchive(taskId: string): UnarchiveResult;
  delete(
    caller: UserCaller,
    input: { taskId: string; clientOpId: string | null },
  ): Promise<DeleteTaskResult>;
  sendCollaborationMessage(
    caller: UserCaller,
    options: SendCollaborationMessageInput,
  ): SendCollaborationMessageResult;
  create(
    caller: Caller,
    input: TaskCreateInput,
    assertCaller?: () => void,
  ): Promise<{ replayed: boolean; result: TaskCreateResult }>;
  cancel(taskId: string): Promise<TaskCancelOutcome["status"]>;
  send(
    principal: AgentCaller,
    targetTaskId: string,
    body: string,
    prepareLocalSend: (
      source: LocalTaskRelationFact | undefined,
      target: LocalTaskRelationFact | undefined,
    ) => SendLabels,
  ): Promise<TaskSendResult>;
  update(command: TaskUpdateHostCommand): { note?: string };
}

function toRelationFact(
  task: TaskRow | undefined,
): LocalTaskRelationFact | undefined {
  return task
    ? { id: task.id, parentId: task.parent_id, title: task.title }
    : undefined;
}

function canonicalHistoryEvent(event: {
  task_id: string;
  seq: number;
  type: string;
  created_at: number;
  from_ref: string;
  data: string;
}) {
  return {
    ...event,
    created_at: isoFromMillis(event.created_at),
  };
}

export function createLocalTaskHost(deps: {
  store: Store;
  tasks?: TaskManager;
  attachmentSecret?: Buffer;
  bashOutputLimit?: number;
  agentIds?: readonly string[];
  pushService?: Pick<PushService, "sendClose">;
  broadcast?: (event: AgentEvent) => void;
  cancelTimeoutMs?: number;
}): LocalTaskHost {
  const { store, tasks } = deps;
  const broadcast = deps.broadcast ?? (() => {});
  const assertAgentCaller = (principal: AgentCaller): void => {
    assertAgentCallerGeneration(requireTasks().authority, principal);
  };
  const reads = createLocalTaskReads({
    store,
    tasks,
    attachmentSecret: deps.attachmentSecret ?? Buffer.alloc(0),
  });
  const writes = createLocalTaskWrites({
    store,
    tasks,
    agentIds: deps.agentIds,
    broadcast,
  });
  const bash = createLocalTaskBash({
    store,
    tasks,
    bashOutputLimit: deps.bashOutputLimit ?? 1_048_576,
    broadcast,
  });
  const prompt = createLocalTaskPrompt({ store, tasks });
  const compact = createLocalTaskCompact({ store, tasks, broadcast });
  const permissions = createLocalTaskPermissions({
    store,
    tasks,
    pushService: deps.pushService,
  });
  const lifecycle = createLocalTaskLifecycle({
    store,
    tasks,
    broadcast,
    assertAgentCaller,
  });

  function requireTasks(): TaskManager {
    if (!tasks) throw new Error("Task manager not available");
    return tasks;
  }

  function requireTask(taskId: string) {
    const task = store.getTask(taskId);
    if (!task) throw new Error("task_not_found");
    return task;
  }

  async function cancelExecution(taskId: string) {
    const taskManager = requireTasks();
    const bridge = taskManager.hasAgentTurn(taskId)
      ? (taskManager.existingTaskExecution(taskId)?.bridge ?? null)
      : null;
    return taskManager.cancelTaskExecution(
      taskId,
      bridge,
      deps.cancelTimeoutMs ?? 0,
    );
  }

  type CreateRelation =
    | { kind: "local"; parentId: string | null }
    | { kind: "external"; parentId: string; remoteHost: string };
  interface InFlightCreate {
    relation: CreateRelation;
    agentId: () => string;
    promise: Promise<TaskCreateResult>;
  }
  const inFlightCreates = new Map<string, InFlightCreate>();

  return {
    executionAvailable: Boolean(tasks),

    assertAgentCaller,

    broadcastConfigUpdate(event) {
      broadcast(event);
    },

    listRestTasks(input) {
      return reads.listRestTasks(input);
    },

    getStatus(caller, input) {
      return reads.getStatus(caller, input);
    },

    getDetail(caller, input) {
      return reads.getDetail(caller, input);
    },

    getSnapshot(input) {
      return reads.getSnapshot(input);
    },

    getEvents(caller, input) {
      return reads.getEvents(caller, input);
    },

    listPermissions(taskId) {
      return tasks?.getPendingPermissions(taskId) ?? [];
    },

    setTitle(taskId, readInput) {
      return writes.setTitle(taskId, readInput);
    },

    startBash(taskId, readInput) {
      return bash.startBash(taskId, readInput);
    },

    cancelBash(taskId) {
      return bash.cancelBash(taskId);
    },

    clear(taskId, readInput) {
      return writes.clear(taskId, readInput);
    },

    bootstrap() {
      return writes.bootstrap();
    },

    submitPrompt(options) {
      return prompt.submitPrompt(options);
    },

    compact(taskId, readInput, onAccepted) {
      return compact.compact(taskId, readInput, onAccepted);
    },

    setConfig(taskId, configId, readInput) {
      return writes.setConfig(taskId, configId, readInput);
    },

    respondPermission(taskId, requestId, readInput) {
      return permissions.respondPermission(taskId, requestId, readInput);
    },

    archive(taskId) {
      return lifecycle.archive(taskId);
    },

    unarchive(taskId) {
      return lifecycle.unarchive(taskId);
    },

    delete(caller, input) {
      return lifecycle.delete(caller, input);
    },

    sendCollaborationMessage(caller, options) {
      return lifecycle.sendCollaborationMessage(caller, options);
    },

    async list(principal) {
      const taskManager = requireTasks();
      const source = requireTask(principal.taskId);
      // A task in an archived tree still needs its own row (relation: self)
      // and its local relatives, so both the active and archived reads are used.
      const entries = store
        .listTasks()
        .concat(store.listTasks({ archived: true }))
        .map((task) => ({
          task,
          relation: collaborationRelation(source, task),
        }))
        .filter(
          (
            entry,
          ): entry is {
            task: TaskRow;
            relation: TaskListItem["relation"];
          } => entry.relation !== null,
        );
      const lastEventTimes = store.getLatestEventTimes(
        entries.map((entry) => entry.task.id),
      );
      return entries.map(({ task, relation }): TaskListItem => ({
        id: task.id,
        title: task.title ?? task.id,
        relation,
        workflowStatus: task.workflow_status,
        executionState: taskManager.getExecutionState(task.id),
        lastAgentActivityAt: taskManager.getLastAgentActivityAt(task.id),
        lastEventAt: isoFromMillisOrNull(lastEventTimes.get(task.id)),
      }));
    },

    async query(command): Promise<TaskQueryResult> {
      const { principal, input, assertLocalTarget } = command;
      const sourceTaskId = principal.taskId;
      const targetId = input.taskId ?? sourceTaskId;
      const source = store.getTask(sourceTaskId);
      const target = store.getTask(targetId);
      assertLocalTarget(toRelationFact(source), toRelationFact(target));
      const resolvedTargetId = target!.id;
      const maxSeq = store.getLastEventSeq(resolvedTargetId);
      const [start, end] = normalizeTaskHistoryRange(input.range, maxSeq);
      const events =
        start > end
          ? []
          : store.getEvents(resolvedTargetId, {
              afterSeq: start - 1,
              beforeSeq: end + 1,
            });
      return buildTaskHistoryQuery({
        taskId: resolvedTargetId,
        events: events.map(canonicalHistoryEvent),
        maxSeq,
        range: input.range,
        text: input.text,
      });
    },

    async read(command): Promise<TaskReadResult> {
      const { principal, input, assertLocalTarget } = command;
      const sourceTaskId = principal.taskId;
      const targetId = input.taskId ?? sourceTaskId;
      const source = store.getTask(sourceTaskId);
      const target = store.getTask(targetId);
      assertLocalTarget(toRelationFact(source), toRelationFact(target));
      const resolvedTargetId = target!.id;
      const uniqueSeqs = uniqueTaskHistorySeqs(input.seqs);
      const events = uniqueSeqs.map((seq) =>
        store.getEvent(resolvedTargetId, seq),
      );
      const missing = uniqueSeqs.filter((_, index) => !events[index]);
      if (missing.length > 0) {
        throw new TaskHistoryError(
          { kind: "unknown_seq", missing },
          JSON.stringify({ error: "unknown_seq", missing }),
        );
      }
      return buildTaskHistoryRead({
        taskId: resolvedTargetId,
        events: events.map((event) => canonicalHistoryEvent(event!)),
        seqs: uniqueSeqs,
      });
    },

    // eslint-disable-next-line complexity -- one command owns caller-specific intent resolution, in-flight occupation, and shared create effects.
    async create(
      caller: Caller,
      input: TaskCreateInput,
      assertCaller?: () => void,
    ): Promise<{ replayed: boolean; result: TaskCreateResult }> {
      const taskManager = requireTasks();
      const agentCaller = caller.kind === "agent" ? caller : null;

      let relation: CreateRelation;
      const requestedAgent = input.agentId;
      let targetAgentId: string;
      let effectiveSource: string;
      let cwd: string | undefined;
      let inheritFromTaskId: string | undefined;
      let localParentIdArg: string | null | undefined;
      let source: TaskRow | null = null;

      if (caller.kind === "user" && input.parentId !== undefined) {
        if (input.parentId.trim() === "") {
          throw new TaskCreateInputError(
            "external_parent_required",
            "parentId must be a non-empty string",
          );
        }
        const parentRow = store.getTaskIncludingDeleted(input.parentId);
        if (parentRow && parentRow.deleted_at !== null) {
          throw new Error("parent_not_found");
        }
        if (!parentRow) {
          if (input.host !== null || caller.tokenName === undefined) {
            throw new Error("parent_not_found");
          }
          if (requestedAgent === undefined) {
            throw new TaskAgentNotConfiguredError("");
          }
          if (!taskManager.isAgentConfigured(requestedAgent)) {
            throw new TaskAgentNotConfiguredError(requestedAgent);
          }
          relation = {
            kind: "external",
            parentId: input.parentId,
            remoteHost: caller.tokenName,
          };
          targetAgentId = requestedAgent;
          effectiveSource = input.source ?? "host";
          cwd = input.cwd;
          inheritFromTaskId = undefined;
          localParentIdArg = undefined;
        } else {
          relation = { kind: "local", parentId: input.parentId };
          if (requestedAgent !== undefined) {
            if (!taskManager.isAgentConfigured(requestedAgent)) {
              throw new TaskAgentNotConfiguredError(requestedAgent);
            }
            targetAgentId = requestedAgent;
          } else {
            const parentAgent = store.getBindingAgent(input.parentId);
            targetAgentId =
              parentAgent && taskManager.isAgentConfigured(parentAgent)
                ? parentAgent
                : taskManager.defaultAgentId;
          }
          effectiveSource = input.source ?? "auto";
          cwd = input.cwd;
          inheritFromTaskId = input.parentId;
          localParentIdArg = input.parentId;
        }
      } else {
        source =
          agentCaller?.taskId !== undefined
            ? requireTask(agentCaller.taskId)
            : null;
        let effectiveParentId: string | undefined;
        if (!agentCaller) {
          if (input.parentId !== undefined) {
            effectiveParentId = input.parentId;
          } else if (store.getTaskIncludingDeleted(store.rootTaskId)) {
            effectiveParentId = store.rootTaskId;
          }
        }
        const expectedLocalParentId = agentCaller
          ? (input.parentId ?? agentCaller.taskId)
          : (effectiveParentId ?? null);
        relation = { kind: "local", parentId: expectedLocalParentId };
        if (requestedAgent !== undefined) {
          if (!taskManager.isAgentConfigured(requestedAgent)) {
            throw new TaskAgentNotConfiguredError(requestedAgent);
          }
          targetAgentId = requestedAgent;
        } else if (source && agentCaller) {
          targetAgentId = taskManager.defaultAgentId;
        } else {
          const parentAgent = effectiveParentId
            ? store.getBindingAgent(effectiveParentId)
            : undefined;
          targetAgentId =
            parentAgent && taskManager.isAgentConfigured(parentAgent)
              ? parentAgent
              : taskManager.defaultAgentId;
        }
        effectiveSource = input.source ?? (agentCaller ? "agent" : "auto");
        cwd =
          source && agentCaller
            ? (() => {
                const requestedCwd = input.cwd
                  ? expandHomePath(input.cwd)
                  : source.cwd;
                return isAbsolute(requestedCwd)
                  ? requestedCwd
                  : resolve(source.cwd, requestedCwd);
              })()
            : input.cwd;
        inheritFromTaskId = expectedLocalParentId ?? undefined;
        localParentIdArg = input.parentId;
      }

      const callerScope =
        caller.kind === "agent"
          ? `agent:${caller.taskId}`
          : `token:${caller.tokenName ?? "anonymous"}`;
      const deterministicId =
        input.opId !== null
          ? opIdentity(TASK_CREATE_NAMESPACE, callerScope, input.opId)
          : undefined;

      const verifyCommittedReplay = (
        existing: TaskRow,
      ): { replayed: true; result: TaskCreateResult } => {
        if (existing.deleted_at !== null) {
          throw new TaskCreateDeletedError();
        }
        const link = store.getExternalParentLink(existing.id);
        const existingAgent =
          store.getBindingAgent(existing.id) ?? taskManager.defaultAgentId;
        if (relation.kind === "external") {
          if (
            link?.remote_host !== relation.remoteHost ||
            link.remote_task_id !== relation.parentId ||
            store.getBindingAgent(existing.id) !== targetAgentId
          ) {
            throw new TaskCreateConflictError();
          }
        } else if (
          link !== undefined ||
          existing.parent_id !== relation.parentId ||
          (requestedAgent !== undefined && existingAgent !== requestedAgent)
        ) {
          throw new TaskCreateConflictError();
        }
        const parentAgentId =
          existing.parent_id !== null
            ? (store.getBindingAgent(existing.parent_id) ?? null)
            : null;
        return {
          replayed: true,
          result: {
            task: {
              id: existing.id,
              title: existing.title,
              agentId: existingAgent,
              cwd: existing.cwd,
              model: existing.model,
              thinking: existing.reasoning_effort,
              parentId: existing.parent_id,
              workflowStatus: existing.workflow_status,
              source: existing.source,
            },
            session: {
              cwdDisplay: abbreviateHomePath(existing.cwd),
              parentAgentId,
              configOptions: taskManager.configOptionsForTask(existing.id),
              agentCommands: taskManager.getAgentCommands(existing.id),
            },
          },
        };
      };

      if (deterministicId) {
        const existing = store.getTaskIncludingDeleted(deterministicId);
        if (existing) return verifyCommittedReplay(existing);

        const inFlight = inFlightCreates.get(deterministicId);
        if (inFlight) {
          const sameRelation =
            inFlight.relation.kind === relation.kind &&
            inFlight.relation.parentId === relation.parentId &&
            (relation.kind === "local" ||
              (inFlight.relation.kind === "external" &&
                inFlight.relation.remoteHost === relation.remoteHost));
          const sameAgent =
            requestedAgent === undefined ||
            inFlight.agentId() === requestedAgent;
          if (!sameRelation || !sameAgent) {
            throw new TaskCreateConflictError();
          }
          const result = await inFlight.promise;
          return { replayed: true, result };
        }
      }

      const resolveTargetTransport = async (): Promise<{
        bridge: DeliveryBridge;
        agentId: string;
      }> => {
        if (requestedAgent === undefined && source && agentCaller) {
          const execution = await taskManager.resolveTaskExecution(source.id);
          return { bridge: execution.bridge, agentId: execution.agentId };
        }
        try {
          return {
            bridge: await taskManager.resolveAgentTransport(targetAgentId),
            agentId: targetAgentId,
          };
        } catch (error) {
          throw new TaskAgentStartError(
            targetAgentId,
            errorMessage(error),
            error instanceof AgentUnavailableError,
            { cause: error },
          );
        }
      };

      const executeCreate = async (): Promise<TaskCreateResult> => {
        const resolved = await resolveTargetTransport();
        const targetBridge = resolved.bridge;
        targetAgentId = resolved.agentId;
        // The resolution above awaited; the caller must still own its execution
        // before anything is created.
        if (agentCaller) assertCaller?.();
        let created: Awaited<ReturnType<TaskManager["createTask"]>>;
        try {
          created = await taskManager.createTask(
            targetBridge,
            cwd,
            inheritFromTaskId,
            effectiveSource,
            {
              ...(deterministicId === undefined ? {} : { id: deterministicId }),
              ...(relation.kind === "external"
                ? {
                    externalParent: {
                      parentId: relation.parentId,
                      remoteHost: relation.remoteHost,
                    },
                  }
                : { parentId: localParentIdArg }),
              title: input.title,
              model: input.model,
              thinking: input.thinking,
              workflowStatus: input.workflowStatus,
              // Only a caller-chosen target is declared here: inheritance keeps
              // the parent-binding assertion in `createTask`, which is the guard
              // that refuses a silently different execution environment.
              agentId: requestedAgent === undefined ? undefined : targetAgentId,
              // Third boundary: the task is persisted only while the caller still
              // owns its execution. `newSession` and the tree lock are awaits, and
              // a rotation can land inside either of them.
              assertCaller: agentCaller ? assertCaller : undefined,
              clientOpId: input.opId ?? undefined,
            },
          );
        } catch (error) {
          if (
            error instanceof Error &&
            error.message === "external_parent_is_local"
          ) {
            throw new TaskCreateConflictError();
          }
          // The target's own schema refused a requested value. The candidates
          // must be this session's, so they travel on the error rather than
          // being looked up in the agent-level cache after the fact.
          if (error instanceof TaskConfigOverrideError) {
            throw new TaskCreateConfigError(
              { ...error, agentId: targetAgentId },
              { cause: error },
            );
          }
          throw error;
        }
        if (agentCaller) assertCaller?.();
        const taskFacts = created.facts;
        return {
          task: {
            id: created.taskId,
            title: taskFacts.title,
            agentId: taskFacts.agentId,
            cwd: agentCaller ? (cwd ?? taskFacts.cwd) : taskFacts.cwd,
            model: taskFacts.model,
            thinking: taskFacts.thinking,
            parentId: taskFacts.parentId,
            workflowStatus: taskFacts.workflowStatus,
            source: taskFacts.source,
          },
          ...(!agentCaller
            ? {
                session: {
                  cwdDisplay: abbreviateHomePath(taskFacts.cwd),
                  parentAgentId:
                    taskFacts.parentId !== null
                      ? (store.getBindingAgent(taskFacts.parentId) ?? null)
                      : null,
                  configOptions: created.configOptions,
                  agentCommands: taskManager.getAgentCommands(created.taskId),
                },
              }
            : {}),
        };
      };

      const work = executeCreate();
      if (deterministicId) {
        const resolveInFlightAgent = () =>
          requestedAgent === undefined && source && agentCaller
            ? (store.getBindingAgent(source.id) ?? taskManager.defaultAgentId)
            : targetAgentId;
        inFlightCreates.set(deterministicId, {
          relation,
          agentId: resolveInFlightAgent,
          promise: work,
        });
      }
      try {
        const result = await work;
        return { replayed: false, result };
      } finally {
        if (
          deterministicId &&
          inFlightCreates.get(deterministicId)?.promise === work
        ) {
          inFlightCreates.delete(deterministicId);
        }
      }
    },

    async cancel(taskId) {
      const result = await cancelExecution(taskId);
      return result.status;
    },

    async send(principal, targetTaskId, body, prepareLocalSend) {
      const sourceTaskId = principal.taskId;
      const source = store.getTask(sourceTaskId);
      const target = store.getTask(targetTaskId);
      const { sourceLabel, targetLabel } = prepareLocalSend(
        toRelationFact(source),
        toRelationFact(target),
      );
      const resolvedTargetId = target!.id;
      const result = {
        messageId: "",
        deliveryId: "",
        targetTaskId: resolvedTargetId,
        targetLabel,
        sourceLabel,
      };
      const created = store.enqueueTargetCollaboration(
        {
          sourceTaskId,
          targetTaskId: resolvedTargetId,
          body,
        },
        ({ messageId, deliveryId }) => {
          result.messageId = messageId;
          result.deliveryId = deliveryId;
          assertAgentCaller(principal);
          store.recordCallerSend({
            id: result.messageId,
            sourceTaskId: principal.taskId,
            directTargetTaskId: result.targetTaskId,
            sourceLabel: result.sourceLabel,
            targetLabel: result.targetLabel,
            body,
            deliveryId: result.deliveryId,
          });
        },
      );
      result.messageId = created.messageId;
      result.deliveryId = created.deliveryId;
      void requireTasks().drainCollaborationDeliveries(result.targetTaskId);
      return result;
    },

    update(command) {
      return lifecycle.update(command);
    },
  };
}
