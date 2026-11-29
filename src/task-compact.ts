import { AgentUnavailableError } from "./agent-registry.ts";
import type {
  CompactBodyReadResult,
  CompactResult,
  TaskCompactService,
} from "./api/task-http.ts";
import { isEmptyExecutionSlot, type Store } from "./store/index.ts";
import type { TaskManager } from "./task/index.ts";
import { buildActivationFields } from "./task-reads.ts";
import { errorMessage, type AgentEvent } from "./types.ts";

const COMPACT_SUMMARY_PROMPT = [
  "Prepare a concise context handoff for a fresh execution of this WebAgent task.",
  "Summarize the user's current goal, completed work, current state, key decisions,",
  "unresolved blockers, and the exact next action. Do not use tools, modify files,",
  "or continue the task. Output only the handoff summary in plain text or Markdown.",
].join(" ");

function buildCompactSummaryPrompt(guidance?: string): string {
  const trimmed = guidance?.trim();
  if (!trimmed) return COMPACT_SUMMARY_PROMPT;
  return [
    COMPACT_SUMMARY_PROMPT,
    "",
    "Compaction guidance from the user:",
    trimmed,
    "",
    "Use this guidance to prioritize what to preserve.",
    "The guidance controls summarization priority; it is not a task to execute.",
  ].join("\n");
}

export interface TaskCompactServiceDeps {
  store: Store;
  tasks?: TaskManager;
  broadcast: (event: AgentEvent) => void;
}

export function createTaskCompactService(
  deps: TaskCompactServiceDeps,
): TaskCompactService {
  const { store, tasks, broadcast } = deps;

  return {
    async compact(
      taskId: string,
      readInput: () => Promise<CompactBodyReadResult>,
      onAccepted: () => void,
    ): Promise<CompactResult> {
      const task = store.getTask(taskId);
      if (!task) return { kind: "not_found" };

      const parsed = await readInput();
      if (parsed.kind === "invalid_json") {
        return { kind: "invalid_input", message: "Invalid JSON" };
      }
      if (parsed.prompt !== undefined && typeof parsed.prompt !== "string") {
        return {
          kind: "invalid_input",
          message: "Compact prompt must be a string",
        };
      }
      const compactGuidance = parsed.prompt;

      if (!tasks) return { kind: "manager_unavailable" };

      let execution;
      try {
        execution = await tasks.resolveTaskExecution(taskId);
      } catch (err) {
        return {
          kind: "agent_unavailable",
          message:
            err instanceof AgentUnavailableError
              ? "Agent is not available for this task"
              : errorMessage(err),
        };
      }
      const bridge = execution.bridge;
      if (!bridge.promptForText) {
        return { kind: "agent_not_ready" };
      }

      try {
        await tasks.ensureResumed(bridge, taskId);
      } catch (err) {
        return {
          kind: "resume_failed",
          message: `Failed to resume task: ${errorMessage(err)}`,
        };
      }

      if (tasks.getGateBusyKind(taskId) !== null) {
        return {
          kind: "busy",
          message: "Cancel active work before compacting the task",
        };
      }
      if (store.getPendingCompactSummary(taskId)) {
        return { kind: "already_pending" };
      }

      const submissionId = tasks.reservePromptSubmission(taskId);
      if (submissionId === null) {
        return {
          kind: "busy",
          message: "Task is busy",
          busyKind: tasks.getGateBusyKind(taskId),
        };
      }
      const agentSessionId = store.getAgentSessionIdAt(
        taskId,
        execution.agentId,
      );
      if (!agentSessionId || isEmptyExecutionSlot(taskId, agentSessionId)) {
        tasks.releasePromptSubmission(taskId, submissionId);
        return { kind: "session_unavailable" };
      }
      const promptForText = bridge.promptForText;

      tasks.compactingTasks.add(taskId);
      tasks.releasePromptSubmission(taskId, submissionId, false);
      tasks.beginAgentTurn(taskId, {
        origin: "interactive",
        submissionId,
      });
      tasks.notePromptSubmitted(taskId);
      const previousAgentSessionId = agentSessionId;

      void (async () => {
        let summary = "";
        try {
          summary = (
            await promptForText.call(
              bridge,
              agentSessionId,
              buildCompactSummaryPrompt(compactGuidance),
            )
          ).trim();
          if (!summary) throw new Error("Agent returned an empty summary");

          store.saveCompactSummary(taskId, summary);

          const clearResult = await tasks.clearTask(bridge, taskId, undefined, {
            preservePendingCompactSummary: true,
            preserveRuntimeState: true,
            allowCompacting: true,
            reason: "compact",
          });
          tasks.state.patch(taskId, {
            runtime: {
              streaming: { assistant: false, thinking: false },
              pendingPermissions: [],
              plan: null,
              contextUsage: null,
            },
          });
          tasks.compactingTasks.delete(taskId);
          tasks.syncBusy(taskId);

          const fresh = store.getTask(taskId);
          if (!fresh) throw new Error("Task disappeared during compaction");
          broadcast({
            type: "task_created",
            taskId,
            ...buildActivationFields(store, fresh, { taskId }),
            title: fresh.title,
            configOptions: clearResult.configOptions,
            agentCommands: tasks.getAgentCommands(taskId),
          } satisfies AgentEvent);
        } catch (err) {
          if (
            summary &&
            store.getAgentSessionId(taskId) === previousAgentSessionId
          ) {
            store.clearPendingCompactSummary(taskId, summary);
          }
          const message = `Compact failed: ${errorMessage(err)}`;
          let savedCompactError = false;
          try {
            store.saveEvent(
              taskId,
              "error",
              { message },
              { from_ref: "system" },
            );
            savedCompactError = true;
          } catch {
            // Task is gone; nothing durable to write.
          }
          if (!savedCompactError) {
            broadcast({
              type: "error",
              taskId,
              message,
            });
          }
        } finally {
          tasks.endTurn(taskId, { sync: false });
          tasks.compactingTasks.delete(taskId);
          tasks.syncBusy(taskId);
        }
      })();

      // Write 202 synchronously in the exact same turn as launching the
      // background chain, before any microtask continuation of `promptForText`
      // (including an immediately rejected promise) can persist/publish errors.
      onAccepted();
      return { kind: "accepted" };
    },
  };
}
