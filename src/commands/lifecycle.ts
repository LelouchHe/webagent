import {
  isTaskCreateError,
  MAX_HOST_CANCEL_SOURCE_LABEL_LENGTH,
  TaskCreateInputError,
  type ArchiveResult,
  type Caller,
  type DeleteTaskResult,
  type HostCaller,
  type RestTaskCreateInput,
  type RestTaskCreateResult,
  type TaskCancelCommand,
  type TaskCancelResult,
  type TaskCreateCommandResult,
  type TaskCreateFailure,
  type TaskCreateInput,
  type UnarchiveResult,
  type UserCaller,
} from "../api/index.ts";
import type { TaskCreateTarget, TaskHost } from "../host/api.ts";
import { validateTaskTitle } from "../shared/task-title.ts";

function truncateUtf16(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value;
  const cut = value.slice(0, maxLength);
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

function formatRemoteCancelSourceLabel(
  sourceTitle: string | null,
  sourceTaskId: string,
): string {
  const trimmedTitle = sourceTitle?.trim();
  return truncateUtf16(
    trimmedTitle && trimmedTitle.length > 0
      ? trimmedTitle
      : sourceTaskId.slice(0, 8),
    MAX_HOST_CANCEL_SOURCE_LABEL_LENGTH,
  );
}

function buildCreateTarget(
  caller: Caller,
  input: TaskCreateInput,
): TaskCreateTarget {
  if (input.agentId?.includes("@")) {
    throw new TaskCreateInputError(
      "invalid_agent",
      "agentId must be a bare agent id",
    );
  }
  const target: TaskCreateTarget = {
    agentId: input.agentId,
    ...(input.host === undefined ? {} : { host: input.host }),
  };
  if (target.host !== undefined && caller.kind === "host") {
    throw new TaskCreateInputError(
      "invalid_remote_host",
      "Host credentials cannot relay a remote target",
    );
  }
  return target;
}

function prepareCreateCommand(caller: Caller, input: TaskCreateInput) {
  if (
    caller.kind === "host" &&
    (typeof input.parentId !== "string" || input.parentId.trim() === "")
  ) {
    throw new TaskCreateInputError(
      "external_parent_required",
      "Host task creation requires a non-empty parentId",
    );
  }
  return {
    caller,
    input,
    target: buildCreateTarget(caller, input),
  };
}

function normalizeCreateFailure(error: unknown): TaskCreateFailure | null {
  if (isTaskCreateError(error)) {
    switch (error.kind) {
      case "agent_not_configured":
        return { kind: "agent_not_configured", agentId: error.agentId };
      case "agent_start":
        return {
          kind: "agent_start",
          agentId: error.agentId,
          reason: error.reason,
          unavailable: error.unavailable,
        };
      case "config":
        return {
          kind: "config",
          reason: error.reason,
          logicalId: error.logicalId,
          agentId: error.agentId,
          requestedValue: error.requestedValue,
          supportedValues: error.supportedValues,
          currentValue: error.currentValue,
        };
      case "conflict":
        return { kind: "conflict", message: error.message };
      case "deleted":
        return { kind: "deleted", message: error.message };
      case "input":
        return {
          kind: "input",
          code: error.code,
          clientMessage: error.clientMessage,
        };
      case "host_not_configured":
        return { kind: "host_not_configured", host: error.host };
      case "remote_config":
        return { kind: "remote_config", logicalId: error.logicalId };
      case "rejected":
        return {
          kind: "rejected",
          host: error.host,
          status: error.status,
          reason: error.reason,
        };
      case "not_sent":
        return { kind: "not_sent", host: error.host, reason: error.reason };
      case "unknown":
        return { kind: "unknown", host: error.host, reason: error.reason };
      case "partial_success":
        return {
          kind: "partial_success",
          host: error.host,
          remoteTaskId: error.remoteTaskId,
        };
    }
  }
  if (error instanceof Error) {
    if (error.message === "parent_not_found") {
      return { kind: "parent_not_found" };
    }
    if (error.message === "execution_replaced") {
      return { kind: "execution_replaced" };
    }
    if (error.message === "target_not_allowed") {
      return { kind: "target_not_allowed" };
    }
    if (error.message === "task_not_found") {
      return { kind: "task_not_found" };
    }
  }
  return null;
}

export interface TaskLifecycleCommands {
  archive(caller: UserCaller, taskId: string): ArchiveResult;
  unarchive(caller: UserCaller, taskId: string): UnarchiveResult;
  delete(
    caller: UserCaller | HostCaller,
    input: { taskId: string; clientOpId: string | null },
  ): Promise<DeleteTaskResult>;
  createFromRest(
    caller: UserCaller | HostCaller,
    input: RestTaskCreateInput,
  ): Promise<RestTaskCreateResult>;
  create(
    caller: Caller,
    input: TaskCreateInput,
  ): Promise<TaskCreateCommandResult>;
  cancel(command: TaskCancelCommand): Promise<TaskCancelResult>;
}

export function createTaskLifecycleCommands(
  host: TaskHost,
): TaskLifecycleCommands {
  return {
    archive(caller, taskId) {
      return host.archive(caller, taskId);
    },

    unarchive(caller, taskId) {
      return host.unarchive(caller, taskId);
    },

    delete(caller, input) {
      return host.delete(caller, input);
    },

    async createFromRest(caller, input) {
      if (!host.executionAvailable) return { kind: "manager_unavailable" };
      const source = input.source ?? "auto";
      const title =
        input.title !== undefined ? validateTaskTitle(input.title) : undefined;
      if (
        title !== undefined &&
        (title === null || (!input.parentId && caller.kind !== "host"))
      ) {
        return {
          kind: "invalid_input",
          message: "a named child needs a non-empty title and a parent",
        };
      }
      const createInput: TaskCreateInput = {
        cwd: input.cwd,
        inheritFromTaskId: input.inheritFromTaskId,
        source,
        parentId: input.parentId,
        title: title ?? undefined,
        workflowStatus: title ? "idle" : undefined,
        agentId: input.agentId,
        host: input.host,
        opId: input.opId,
      };
      try {
        const created = await host.create(
          prepareCreateCommand(caller, createInput),
        );
        return { kind: "created", result: created };
      } catch (error) {
        const failure = normalizeCreateFailure(error);
        if (failure) return failure;
        throw error;
      }
    },

    async create(caller, input) {
      try {
        const result = await host.create(prepareCreateCommand(caller, input));
        return { kind: "ok", result };
      } catch (error) {
        const failure = normalizeCreateFailure(error);
        if (failure) return failure;
        throw error;
      }
    },

    cancel(command) {
      if (command.kind === "host") {
        return host.cancel({
          kind: "host",
          hostName: command.hostName,
          taskId: command.taskId,
          actor: command.actor,
        });
      }
      if (command.kind === "user") {
        return host.cancel({
          kind: "user",
          taskId: command.taskId,
        });
      }
      return host.cancel({
        kind: "agent",
        principal: command.principal,
        targetTaskId: command.targetTaskId,
        reason: command.reason,
        formatRemoteSourceLabel: formatRemoteCancelSourceLabel,
      });
    },
  };
}
