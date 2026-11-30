import {
  TaskHistoryError,
  type AgentCaller,
  type GetTaskDetailResult,
  type GetTaskEventsInput,
  type GetTaskEventsResult,
  type GetTaskSnapshotResult,
  type GetTaskStatusResult,
  type HostCaller,
  type RestTaskListInput,
  type TaskListCommandResult,
  type TaskListEntry,
  type TaskListItem,
  type TaskQueryCommandResult,
  type TaskQueryInput,
  type TaskReadCommandResult,
  type TaskReadInput,
  type UserCaller,
} from "../api/index.ts";
import type { TaskHost } from "../host/api.ts";
import { assertLocalHistoryTarget } from "./relations.ts";

const RELATION_ORDER: Record<TaskListItem["relation"], number> = {
  self: 0,
  parent: 1,
  child: 2,
};

export interface TaskReadCommands {
  readonly executionAvailable: boolean;
  list(caller: AgentCaller): Promise<TaskListCommandResult>;
  query(
    caller: AgentCaller,
    input: TaskQueryInput,
  ): Promise<TaskQueryCommandResult>;
  read(
    caller: AgentCaller,
    input: TaskReadInput,
  ): Promise<TaskReadCommandResult>;
  listRestTasks(
    caller: UserCaller,
    input: RestTaskListInput,
  ): Promise<TaskListEntry[]>;
  getStatus(
    caller: UserCaller | HostCaller,
    input: { taskId: string },
  ): GetTaskStatusResult;
  getDetail(
    caller: UserCaller | HostCaller,
    input: { taskId: string; warm: boolean },
  ): GetTaskDetailResult;
  getSnapshot(
    caller: UserCaller,
    input: { taskId: string; warm: boolean },
  ): GetTaskSnapshotResult;
  getEvents(
    caller: UserCaller | HostCaller,
    input: GetTaskEventsInput,
  ): GetTaskEventsResult;
}

export function createTaskReadCommands(host: TaskHost): TaskReadCommands {
  return {
    get executionAvailable() {
      return host.executionAvailable;
    },

    async list(caller) {
      try {
        const items = await host.list(caller);
        return {
          kind: "ok",
          items: [...items].sort(
            (left, right) =>
              RELATION_ORDER[left.relation] - RELATION_ORDER[right.relation] ||
              left.id.localeCompare(right.id),
          ),
        };
      } catch (error) {
        if (error instanceof Error) {
          if (error.message === "execution_replaced") {
            return { kind: "execution_replaced" };
          }
          if (error.message === "task_not_found") {
            return { kind: "task_not_found" };
          }
        }
        throw error;
      }
    },

    async query(caller, input) {
      try {
        const data = await host.query({
          principal: caller,
          input,
          assertLocalTarget: assertLocalHistoryTarget,
        });
        return { kind: "ok", data };
      } catch (error) {
        if (
          error instanceof TaskHistoryError &&
          error.detail.kind === "query_response_too_large"
        ) {
          return {
            kind: "response_too_large",
            requiredBytes: error.detail.requiredBytes,
            limitBytes: error.detail.limitBytes,
            maxSeq: error.detail.maxSeq,
            hintRange: error.detail.hintRange,
          };
        }
        if (error instanceof Error) {
          if (error.message === "execution_replaced") {
            return { kind: "execution_replaced" };
          }
          if (error.message === "target_not_allowed") {
            return { kind: "target_not_allowed" };
          }
        }
        throw error;
      }
    },

    async read(caller, input) {
      try {
        const data = await host.read({
          principal: caller,
          input,
          assertLocalTarget: assertLocalHistoryTarget,
        });
        return { kind: "ok", data };
      } catch (error) {
        if (error instanceof TaskHistoryError) {
          switch (error.detail.kind) {
            case "unknown_seq":
              return { kind: "unknown_seq", missing: error.detail.missing };
            case "too_many_seqs":
              return { kind: "too_many_seqs", limit: error.detail.limit };
            case "read_response_too_large":
              return {
                kind: "response_too_large",
                requiredBytes: error.detail.requiredBytes,
                limitBytes: error.detail.limitBytes,
                seqs: error.detail.seqs,
              };
            case "query_response_too_large":
              throw error;
          }
        }
        if (error instanceof Error) {
          if (error.message === "execution_replaced") {
            return { kind: "execution_replaced" };
          }
          if (error.message === "target_not_allowed") {
            return { kind: "target_not_allowed" };
          }
        }
        throw error;
      }
    },

    async listRestTasks(caller, input) {
      return host.listRestTasks(caller, input);
    },

    getStatus(caller, input) {
      return host.getStatus(caller, input);
    },

    getDetail(caller, input) {
      return host.getDetail(caller, input);
    },

    getSnapshot(caller, input) {
      return host.getSnapshot(caller, input);
    },

    getEvents(caller, input) {
      return host.getEvents(caller, input);
    },
  };
}
