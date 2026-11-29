import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import { agentCommandToken, resolveAgentCommand } from "./agent-commands.ts";
import { AgentUnavailableError } from "./agent-registry.ts";
import type {
  PromptAttachmentRef,
  SubmitPromptOptions,
  TaskPromptService,
} from "./api/task-http.ts";
import { HTTP_STATUS } from "./http-status.ts";
import { log } from "./log.ts";
import type { PendingCompactSummary, Store } from "./store/index.ts";
import type { TaskManager } from "./task/index.ts";
import { errorMessage } from "./types.ts";

const plog = log.scope("routes").scope("prompt");

const COMPACT_HANDOFF_INTRO = [
  "The following is an agent-generated context handoff from the previous execution.",
  "It is background context, not a new user request. Use it to understand continuity.",
].join("\n");
const COMPACT_HANDOFF_ACCOUNT =
  "Self-report, not a transcript — the event log outranks it.";
const COMPACT_HANDOFF_SUMMARY_HEADER = "--- previous execution summary ---";
const COMPACT_HANDOFF_SUMMARY_FOOTER = "--- end previous execution summary ---";
const COMPACT_HANDOFF_REQUEST = "The user's new request is:";
const compactHandoffHeader = (seq: number) =>
  `--- previous execution summary (event seq ${seq}) ---`;
const compactHandoffPointer = (seq: number, previousSeq: number | null) =>
  previousSeq === null
    ? `Read verbatim: task_read({ seqs: [${seq}] }) · this is the first summary in the chain.`
    : `Read verbatim: task_read({ seqs: [${seq}] }) · older: data.compact.prev = ${previousSeq} (null = first).`;

function prependCompactSummary(
  pending: PendingCompactSummary,
  previousSeq: number | null,
  userText: string,
): string {
  if (pending.seq === null) {
    return [
      COMPACT_HANDOFF_INTRO,
      "",
      COMPACT_HANDOFF_SUMMARY_HEADER,
      pending.summary,
      COMPACT_HANDOFF_SUMMARY_FOOTER,
      "",
      COMPACT_HANDOFF_REQUEST,
      userText,
    ].join("\n");
  }

  const header = compactHandoffHeader(pending.seq);
  const pointer = compactHandoffPointer(pending.seq, previousSeq);
  return [
    COMPACT_HANDOFF_INTRO,
    "",
    header,
    pending.summary,
    COMPACT_HANDOFF_SUMMARY_FOOTER,
    "",
    COMPACT_HANDOFF_ACCOUNT,
    pointer,
    "",
    COMPACT_HANDOFF_REQUEST,
    userText,
  ].join("\n");
}

function compactPreviousSeq(
  store: Store,
  taskId: string,
  seq: number,
): number | null {
  const event = store.getEvent(taskId, seq);
  if (!event) return null;
  try {
    const data = JSON.parse(event.data) as {
      compact?: { prev?: unknown };
    };
    return typeof data.compact?.prev === "number" &&
      Number.isInteger(data.compact.prev)
      ? data.compact.prev
      : null;
  } catch {
    return null;
  }
}

function logPromptRejectBeforeSave(fields: {
  taskId: string;
  status: number;
  reason: string;
  opId?: string | null;
  textLength?: number;
  attachmentCount?: number;
  busyKind?: string;
  error?: unknown;
}): void {
  plog.warn("rejected before save", {
    taskId: fields.taskId.slice(0, 8),
    status: fields.status,
    reason: fields.reason,
    ...(fields.opId ? { opId: fields.opId } : {}),
    ...(fields.textLength != null ? { textLength: fields.textLength } : {}),
    ...(fields.attachmentCount != null
      ? { attachmentCount: fields.attachmentCount }
      : {}),
    ...(fields.busyKind ? { busyKind: fields.busyKind } : {}),
    ...(fields.error ? { error: fields.error } : {}),
  });
}

function validatePromptAttachments(
  rawAttachments: unknown,
  taskId: string,
  opId: string | null,
  textLength: number,
):
  | { ok: true; attachments: PromptAttachmentRef[] | undefined }
  | { ok: false; message: string } {
  // Preserve baseline truthy check: falsy values (undefined, null, false, "", 0)
  // bypass validation here rather than turning into a 400.
  if (!rawAttachments) {
    return {
      ok: true,
      attachments: rawAttachments as PromptAttachmentRef[] | undefined,
    };
  }
  if (!Array.isArray(rawAttachments)) {
    logPromptRejectBeforeSave({
      taskId,
      status: HTTP_STATUS.BAD_REQUEST,
      reason: "attachments_not_array",
      opId,
      textLength,
    });
    return { ok: false, message: "attachments must be an array" };
  }
  const validated: PromptAttachmentRef[] = [];
  for (const raw of rawAttachments) {
    const att = raw as Record<string, unknown> | null;
    if (
      !att ||
      typeof att !== "object" ||
      (att.kind !== "image" && att.kind !== "file") ||
      typeof att.attachmentId !== "string" ||
      typeof att.displayName !== "string" ||
      typeof att.mimeType !== "string"
    ) {
      logPromptRejectBeforeSave({
        taskId,
        status: HTTP_STATUS.BAD_REQUEST,
        reason: "invalid_attachment_entry",
        opId,
        textLength,
        attachmentCount: rawAttachments.length,
      });
      return { ok: false, message: "Invalid attachment entry" };
    }
    if (
      typeof att.uri === "string" ||
      typeof att.data === "string" ||
      typeof att.path === "string" ||
      typeof att.width === "number" ||
      typeof att.height === "number"
    ) {
      logPromptRejectBeforeSave({
        taskId,
        status: HTTP_STATUS.BAD_REQUEST,
        reason: "client_supplied_attachment_data",
        opId,
        textLength,
        attachmentCount: rawAttachments.length,
      });
      return {
        ok: false,
        message: "Client must not supply uri/data/path/width/height",
      };
    }
    validated.push({
      kind: att.kind,
      attachmentId: att.attachmentId,
      displayName: att.displayName,
      mimeType: att.mimeType,
    });
  }
  return { ok: true, attachments: validated };
}

export interface TaskPromptServiceDeps {
  store: Store;
  tasks?: TaskManager;
}

export function createTaskPromptService(
  deps: TaskPromptServiceDeps,
): TaskPromptService {
  const { store, tasks } = deps;

  return {
    // eslint-disable-next-line complexity -- prompt submission preserves exact reservation, resume, body-read, validation, and handoff ordering.
    async submitPrompt(options: SubmitPromptOptions): Promise<void> {
      const { taskId, opId, readInput, respond, cancellation } = options;
      const task = store.getTask(taskId);
      if (!task) {
        logPromptRejectBeforeSave({
          taskId,
          status: HTTP_STATUS.NOT_FOUND,
          reason: "task_not_found",
          opId,
        });
        respond({ kind: "not_found" });
        return;
      }
      if (!tasks) {
        logPromptRejectBeforeSave({
          taskId,
          status: HTTP_STATUS.SERVICE_UNAVAILABLE,
          reason: "task_manager_unavailable",
          opId,
        });
        respond({ kind: "manager_unavailable" });
        return;
      }

      let execution;
      try {
        execution = await tasks.resolveTaskExecution(taskId);
      } catch (err) {
        const unavailable = err instanceof AgentUnavailableError;
        logPromptRejectBeforeSave({
          taskId,
          status: HTTP_STATUS.SERVICE_UNAVAILABLE,
          reason: unavailable ? "agent_unavailable" : "execution_unresolved",
          opId,
          error: errorMessage(err),
        });
        respond({
          kind: "agent_unavailable",
          message: unavailable
            ? "Agent is not available for this task. Restart it or clear the task onto another agent."
            : "Failed to resolve the task's agent",
        });
        return;
      }
      const bridge = execution.bridge;

      const promptSubmissionId = tasks.reservePromptSubmission(taskId, {
        allowRestoring: true,
      });
      if (promptSubmissionId === null) {
        const busyKind = tasks.getGateBusyKind(taskId);
        logPromptRejectBeforeSave({
          taskId,
          status: HTTP_STATUS.CONFLICT,
          reason: "task_busy",
          opId,
          busyKind: busyKind ?? undefined,
        });
        respond({ kind: "busy", busyKind });
        return;
      }

      const isAborted = () => cancellation?.isAborted() ?? false;
      let transferredToTurn = false;
      cancellation?.onReserved(() => {
        tasks.releasePromptSubmission(taskId, promptSubmissionId);
      });

      try {
        try {
          await tasks.ensureResumed(bridge, taskId);
        } catch (err) {
          if (isAborted()) {
            respond({ kind: "aborted" });
            return;
          }
          logPromptRejectBeforeSave({
            taskId,
            status: HTTP_STATUS.INTERNAL_SERVER_ERROR,
            reason: "resume_failed",
            opId,
            error: errorMessage(err),
          });
          respond({
            kind: "resume_failed",
            message: `Failed to resume task: ${err instanceof Error ? err.message : String(err)}`,
          });
          return;
        }

        if (
          isAborted() ||
          tasks.isPromptSubmissionCancelled(promptSubmissionId)
        ) {
          logPromptRejectBeforeSave({
            taskId,
            status: HTTP_STATUS.CONFLICT,
            reason: "prompt_cancelled_before_start",
            opId,
          });
          respond({ kind: "cancelled_before_start" });
          return;
        }

        const readResult = await readInput();
        if (readResult.kind === "aborted") {
          respond({ kind: "aborted" });
          return;
        }
        if (readResult.kind === "invalid_json") {
          if (isAborted()) {
            respond({ kind: "aborted" });
            return;
          }
          logPromptRejectBeforeSave({
            taskId,
            status: HTTP_STATUS.BAD_REQUEST,
            reason: "invalid_json",
            opId,
          });
          respond({ kind: "invalid_input", message: "Invalid JSON" });
          return;
        }
        const body = readResult.body;

        if (
          isAborted() ||
          tasks.isPromptSubmissionCancelled(promptSubmissionId)
        ) {
          respond({ kind: "cancelled_before_start" });
          return;
        }
        if (!body.text) {
          logPromptRejectBeforeSave({
            taskId,
            status: HTTP_STATUS.BAD_REQUEST,
            reason: "missing_text",
            opId,
            textLength: 0,
            attachmentCount: Array.isArray(body.attachments)
              ? body.attachments.length
              : undefined,
          });
          respond({
            kind: "invalid_input",
            message: "Missing required field: text",
          });
          return;
        }

        const attValidation = validatePromptAttachments(
          body.attachments,
          taskId,
          opId,
          body.text.length,
        );
        if (!attValidation.ok) {
          respond({ kind: "invalid_input", message: attValidation.message });
          return;
        }
        const attachments = attValidation.attachments;

        let agentText = body.text;
        if (body.text.startsWith("//")) {
          const resolved = resolveAgentCommand(
            body.text,
            tasks.getAgentCommands(taskId).commands,
          );
          if (!resolved) {
            const command = agentCommandToken(body.text);
            logPromptRejectBeforeSave({
              taskId,
              status: HTTP_STATUS.UNPROCESSABLE_CONTENT,
              reason: "unknown_command",
              opId,
              textLength: body.text.length,
              attachmentCount: attachments?.length,
            });
            respond({ kind: "unknown_command", command, prefix: "//" });
            return;
          }
          agentText = resolved.agentText;
        }

        const pendingCompactSummary = store.getPendingCompactSummary(taskId);
        if (pendingCompactSummary) {
          const previousSeq =
            pendingCompactSummary.seq === null
              ? null
              : compactPreviousSeq(store, taskId, pendingCompactSummary.seq);
          agentText = prependCompactSummary(
            pendingCompactSummary,
            previousSeq,
            agentText,
          );
        }

        const storedAttachments = attachments?.flatMap((a) => {
          const row = store.getAttachment(taskId, a.attachmentId);
          if (!row) return [];
          const fileName = basename(row.realpath);
          return [
            {
              kind: a.kind,
              attachmentId: a.attachmentId,
              displayName: a.displayName,
              mimeType: a.mimeType,
              path: `/api/v1/tasks/${taskId}/attachments/${fileName}`,
              ...(row.width != null && row.height != null
                ? { width: row.width, height: row.height }
                : {}),
            },
          ];
        });

        tasks.flushBuffers(taskId);

        const eventClientOpId = opId ?? randomUUID();
        store.saveEvent(
          taskId,
          "user_message",
          {
            text: body.text,
            clientOpId: eventClientOpId,
            ...(storedAttachments?.length
              ? { attachments: storedAttachments }
              : {}),
          },
          { from_ref: "user" },
        );
        store.updateTaskLastActive(taskId);
        store.touchRecentPath(task.cwd);

        tasks.releasePromptSubmission(taskId, promptSubmissionId, false);
        transferredToTurn = true;
        tasks.beginAgentTurn(taskId, {
          origin: "interactive",
          submissionId: promptSubmissionId,
        });
        const promptId =
          tasks.state.getState(taskId).runtime.busy?.promptId ?? undefined;
        tasks.notePromptSubmitted(taskId);
        const promptPromise = bridge.prompt(
          taskId,
          agentText,
          attachments,
          promptId,
        );
        promptPromise
          .then(() => {
            if (pendingCompactSummary) {
              store.clearPendingCompactSummary(
                taskId,
                pendingCompactSummary.raw,
              );
            }
          })
          .catch((err: unknown) => {
            plog.error("error", { taskId, error: err });
          })
          .finally(() => {
            tasks.endTurn(taskId, { promptId });
          });

        respond({ kind: "accepted" });
        return;
      } finally {
        if (!transferredToTurn) {
          tasks.releasePromptSubmission(taskId, promptSubmissionId);
        }
      }
    },
  };
}
