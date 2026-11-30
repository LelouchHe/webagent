import type {
  AgentCaller,
  GetTaskDetailResult,
  GetTaskEventsInput,
  GetTaskEventsResult,
  GetTaskSnapshotResult,
  GetTaskStatusResult,
  HostCaller,
  RestTaskListInput,
  TaskListEntry,
  TaskListItem,
  TaskQueryInput,
  TaskQueryResult,
  TaskReadInput,
  TaskReadResult,
  UserCaller,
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
  list(caller: AgentCaller): Promise<TaskListItem[]>;
  query(caller: AgentCaller, input: TaskQueryInput): Promise<TaskQueryResult>;
  read(caller: AgentCaller, input: TaskReadInput): Promise<TaskReadResult>;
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
      const items = await host.list(caller);
      return [...items].sort(
        (left, right) =>
          RELATION_ORDER[left.relation] - RELATION_ORDER[right.relation] ||
          left.id.localeCompare(right.id),
      );
    },

    async query(caller, input) {
      return host.query({
        principal: caller,
        input,
        assertLocalTarget: assertLocalHistoryTarget,
      });
    },

    async read(caller, input) {
      return host.read({
        principal: caller,
        input,
        assertLocalTarget: assertLocalHistoryTarget,
      });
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
