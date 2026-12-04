// User input handling: send, cancel, keyboard shortcuts

import {
  state,
  dom,
  setInputValue,
  setBusy,
  sendCancel,
  getSelectConfigOption,
  updateModeUI,
  refreshInputActions,
} from "./state.ts";
import {
  addMessage,
  addSystem,
  addBashBlock,
  showWaiting,
  hideWaiting,
  maintainBottomAnchorDuring,
  finishAssistant,
  finishThinking,
} from "./render.ts";
import {
  handleSlashCommand,
  hideSlashMenu,
  handleSlashMenuKey,
  isSlashMenuOpen,
} from "./commands.ts";
import { renderAttachPreview } from "./attachments.ts";
import { registerInputHandlers } from "./input-actions.ts";
import { publishPreview, cancelPreview } from "./share/commands.ts";
import * as api from "./api.ts";
import {
  agentCommandToken,
  resolveAgentCommand,
} from "../../src/agent-commands.ts";
import { isLocalCommand } from "./input-command.ts";
import { executeTaskCommand, isTaskCommand } from "./task-command.ts";
import { HTTP_STATUS } from "../../src/http-status.ts";

function isConnected(): boolean {
  return state.clientId !== null;
}

// Wire up cancel-timeout feedback (state.js cannot import render.js directly)
state._onCancelTimeout = () =>
  addSystem("warn: Agent not responding to cancel");

// eslint-disable-next-line complexity -- dispatches independent input modes before normal prompt submission
function sendMessage() {
  const text = dom.input.value.trim();
  if (!text && state.pendingAttachments.length === 0) return;
  const isAgentCommand = text.startsWith("//");

  // Task-target commands (`+` / `@`) are handled locally and may submit while busy.
  if (isTaskCommand(text) && state.pendingAttachments.length === 0) {
    const raw = dom.input.value;
    setInputValue("");
    dom.input.style.height = "auto";
    dom.inputArea.classList.remove("bash-mode");
    void executeTaskCommand(raw);
    return;
  }

  // Slash commands and bash always go through, even while busy
  if (isLocalCommand(text) && state.pendingAttachments.length === 0) {
    setInputValue("");
    dom.input.style.height = "auto";
    void handleSlashCommand(text);
    return;
  }

  if (text.startsWith("!") && state.pendingAttachments.length === 0) {
    const command = text.slice(1).trim();
    if (!command) return;
    if (!state.taskId) {
      addSystem("warn: Task not ready yet, please wait…");
      return;
    }
    if (!isConnected()) {
      addSystem("warn: Not connected, please retry");
      return;
    }
    setInputValue("");
    dom.input.style.height = "auto";
    dom.inputArea.classList.remove("bash-mode");
    addBashBlock(command, true);
    state.sentBashForTask = state.taskId;
    api.execBash(state.taskId, command).catch(() => {});
    setBusy(true);
    return;
  }

  // Regular messages require agent to be idle
  if (state.busy) return;

  if (isAgentCommand && !resolveAgentCommand(text, state.agentCommands)) {
    const command = agentCommandToken(text);
    addSystem(
      `err: Unknown command "${command}". Type // to see available commands.`,
    );
    return;
  }

  setInputValue("");
  dom.input.style.height = "auto";
  dom.inputArea.classList.remove("bash-mode");

  if (!state.taskId) {
    addSystem("warn: Task not ready yet, please wait…");
    return;
  }

  if (!isConnected()) {
    addSystem("warn: Not connected, please retry");
    return;
  }

  // The sender suppresses its own user_message SSE echo, so it must apply the
  // same turn boundary locally before mounting the optimistic user bubble.
  // Otherwise a late assistant stream from the prior turn remains current and
  // the next response is appended above the user's new message.
  // Keep provisional idle preview DOM addressable by (epoch, segmentId) so a
  // /prompt-triggered flush seals it in-place above the optimistic user bubble
  // rather than duplicating or appending below it.
  if (state.currentThinkingEl) {
    state.currentThinkingEl.dataset.previewProvisional = "1";
  }
  if (state.currentAssistantEl) {
    state.currentAssistantEl.dataset.previewProvisional = "1";
  }
  finishThinking();
  finishAssistant();
  state.awaitingOwnUserEcho = true;
  state.reconcileAfterOwnUserEcho = false;
  const promptOpId = api.newOpId();
  const submitTaskId = state.taskId;
  const submitGen = state.taskSwitchGen;
  state.sentMessageOpId = promptOpId;

  // Render user_message body locally with attachment markers so the on-send
  // bubble matches the shape SSE replay produces after reload.
  //
  // For files we render a placeholder chip first, then swap it for a real
  // <a class=user-file> the moment the upload resolves and we have the
  // signed URL — without this swap the sender would be stuck on the text
  // chip until reload (sender's own SSE echo is suppressed below via
  // sentMessageForTask). See test/e2e/file-attachment-download.spec.ts.
  const msgEl = addMessage("user", text || "(attachment)");
  msgEl.dataset.optimisticOpId = promptOpId;
  const fileChips: (HTMLElement | null)[] = [];
  for (const att of state.pendingAttachments) {
    if (att.kind === "image" && att.previewUrl) {
      const imgEl = document.createElement("img");
      imgEl.className = "user-image";
      imgEl.src = att.previewUrl;
      imgEl.alt = att.name;
      msgEl.appendChild(imgEl);
      fileChips.push(null);
    } else {
      const note = document.createElement("div");
      note.className = "user-attachment";
      note.textContent = `[${att.kind}: ${att.name}]`;
      msgEl.appendChild(note);
      fileChips.push(note);
    }
  }

  // Upload attachments to server, then send prompt via REST
  const attachments = state.pendingAttachments.slice();
  state.pendingAttachments.length = 0;
  renderAttachPreview();

  const onSendError = (err: unknown) => {
    handleSendError(err, {
      taskId: submitTaskId,
      gen: submitGen,
      opId: promptOpId,
      text,
      isAgentCommand,
      messageEl: msgEl,
      attachments,
    });
  };

  if (attachments.length > 0) {
    void Promise.all(
      attachments.map((att) => {
        const fd = new FormData();
        fd.append("file", att.file, att.name);
        // eslint-disable-next-line webagent/no-direct-network -- multipart attachment upload (close: contract-12 byte channel)
        return fetch(`/api/v1/tasks/${state.taskId}/attachments`, {
          method: "POST",
          body: fd,
        })
          .then(
            (r) =>
              r.json() as Promise<{
                attachmentId: string;
                displayName: string;
                mimeType: string;
                kind: "image" | "file";
                url: string;
              }>,
          )
          .then((j) => ({
            kind: j.kind,
            attachmentId: j.attachmentId,
            displayName: j.displayName,
            mimeType: j.mimeType,
            url: j.url,
          }));
      }),
    ).then((uploaded) => {
      if (!isConnected()) {
        msgEl.remove();
        addSystem("warn: Not connected, please retry");
        state.awaitingOwnUserEcho = false;
        state.reconcileAfterOwnUserEcho = false;
        setBusy(false);
        return;
      }
      // Swap each file chip for a real <a class=user-file> using the
      // signed URL the server just returned. After this the on-send
      // bubble matches the post-reload SSE-replay bubble exactly, so
      // the user sees a real link without having to switch tasks.
      for (let i = 0; i < uploaded.length; i++) {
        const chip = fileChips[i];
        if (!chip) continue;
        const u = uploaded[i];
        if (u.kind === "image" || !u.url) continue;
        const link = document.createElement("a");
        link.className = "user-file";
        link.href = u.url;
        link.target = "_blank";
        link.rel = "noopener";
        link.download = u.displayName;
        link.textContent = u.displayName;
        chip.replaceWith(link);
      }
      // url is a frontend-only convenience for the swap above; the
      // server contract for /prompt does not include it.
      const refs = uploaded.map(
        ({ kind, attachmentId, displayName, mimeType }) => ({
          kind,
          attachmentId,
          displayName,
          mimeType,
        }),
      );
      api
        .sendMessage(
          state.taskId!,
          text || "What is in this attachment?",
          refs,
          promptOpId,
        )
        .catch(onSendError);
    });
  } else {
    api
      .sendMessage(state.taskId, text, undefined, promptOpId)
      .catch(onSendError);
  }
  state.turnEnded = false;
  state.sentMessageForTask = state.taskId;
  setBusy(true);
  showWaiting();
}

function handleSendError(
  err: unknown,
  context?: {
    taskId: string | null;
    gen: number;
    opId: string;
    text: string;
    isAgentCommand: boolean;
    messageEl: HTMLElement;
    attachments: typeof state.pendingAttachments;
  },
) {
  // Ignore stale errors from a previous task or navigation generation.
  if (
    context &&
    (context.taskId !== state.taskId || context.gen !== state.taskSwitchGen)
  ) {
    return;
  }

  // Positive echo wins: if this optimistic bubble was already claimed by the
  // persisted user_message, ignore a late/transport error on the POST response.
  if (context && !context.messageEl.hasAttribute("data-optimistic-op-id")) {
    return;
  }

  const isLatestSubmission = !context || state.sentMessageOpId === context.opId;

  if (api.isRejectedApiError(err)) {
    if (isLatestSubmission) {
      state.awaitingOwnUserEcho = false;
      state.sentMessageOpId = null;
      setBusy(false);
      hideWaiting();
    }
    if (
      context?.isAgentCommand &&
      err.status === HTTP_STATUS.UNPROCESSABLE_CONTENT
    ) {
      context.messageEl.remove();
      if (isLatestSubmission) {
        state.sentMessageForTask = null;
        setInputValue(context.text);
        state.pendingAttachments.push(...context.attachments);
        renderAttachPreview();
      }
      const command = agentCommandToken(context.text);
      addSystem(
        `err: Unknown command "${command}". Type // to see available commands.`,
      );
      return;
    }
    addSystem(`err: ${err.message}`);
    return;
  }

  // Unknown outcome (network/timeout/5xx/409 op_aborted): do NOT treat as a
  // definite server refusal, do NOT unconditionally clobber busy/waiting if a
  // newer submission took over, and let catchUp + snapshot reconcile busy.
  if (context?.messageEl) {
    context.messageEl.setAttribute("data-optimistic-unknown", "1");
  }
  const msg = err instanceof Error ? err.message : String(err);
  addSystem(`warn: send outcome unknown (${msg}) — syncing…`);
  if (state.taskId) {
    void import("./connection.ts").then((m) => m.triggerCatchUp());
  }
}

function doCancel() {
  if (!state.busy || !state.taskId) return;
  const retry = state.cancelStatus !== null;
  addSystem(retry ? "^C retrying cancel…" : "^C cancelling…");
  void sendCancel()
    .then(() => {})
    .catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      addSystem(`err: cancel failed — ${message}`);
    });
}

// --- Event listeners ---

registerInputHandlers({
  send: sendMessage,
  cancel: doCancel,
  attach: () => {
    dom.fileInput.click();
  },
  publish: () => {
    void publishPreview();
  },
  cancelPreview,
});
// Initial paint so buttons reflect default-mode state at boot.
refreshInputActions();

dom.input.addEventListener("keydown", (e) => {
  // Slash menu navigation
  if (handleSlashMenuKey(e)) {
    e.preventDefault();
    return;
  }
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    hideSlashMenu();
    sendMessage();
    return;
  }
  // Ctrl+U to upload file
  if (e.key === "u" && (e.ctrlKey || e.metaKey) && !e.shiftKey) {
    e.preventDefault();
    dom.fileInput.click();
    return;
  }
});

// Global Escape to dismiss slash menu
document.addEventListener("keydown", (e) => {
  // Ctrl+C: in preview → cancel preview; busy turn → cancel prompt;
  // otherwise fall through to native copy. Selection-aware so Ctrl+C
  // over highlighted text still copies.
  if (e.key === "c" && (e.ctrlKey || e.metaKey) && !e.shiftKey) {
    const selectionText = window.getSelection()?.toString();
    const hasSelection =
      Boolean(selectionText) ||
      dom.input.selectionStart !== dom.input.selectionEnd;
    if (!hasSelection) {
      if (state.previewToken) {
        e.preventDefault();
        cancelPreview();
        return;
      }
      if (state.busy) {
        e.preventDefault();
        doCancel();
        return;
      }
    }
  }
  if (e.key === "Escape" && isSlashMenuOpen()) {
    e.preventDefault();
    hideSlashMenu();
    dom.input.focus();
  }
});

// Cycle mode helper
let lastModeUnavailableWarnTs = 0;
async function cycleMode(): Promise<void> {
  const opt = getSelectConfigOption("mode");
  if (!opt?.options.length) {
    if (Date.now() - lastModeUnavailableWarnTs > 3000) {
      addSystem(
        "Mode switcher temporarily unavailable. Try `/new` to start a fresh task.",
      );
      lastModeUnavailableWarnTs = Date.now();
    }
    return;
  }
  const idx = opt.options.findIndex((o) => o.value === opt.currentValue);
  const next = opt.options[(idx + 1) % opt.options.length];
  const previousValue = opt.currentValue;
  // The cycle is only announced once the server stored it; a failed write
  // rolls the selector back instead of leaving the UI ahead of the task.
  opt.currentValue = next.value;
  updateModeUI();
  try {
    await api.setConfig(state.taskId!, "mode", next.value);
    addSystem(`Mode → ${next.name}`);
  } catch (e) {
    opt.currentValue = previousValue;
    updateModeUI();
    addSystem(`err: ${(e as Error).message}`);
  }
}

// Global Ctrl+M to cycle mode
document.addEventListener("keydown", (e) => {
  if (e.key === "m" && (e.ctrlKey || e.metaKey) && !e.shiftKey) {
    e.preventDefault();
    void cycleMode();
  }
});

// Preview-mode shortcut: only ^P (publish). ^C cancel is handled by the
// general Ctrl+C handler above (preview takes priority over busy).
document.addEventListener("keydown", (e) => {
  if (!state.previewToken) return;
  if (!(e.ctrlKey || e.metaKey) || e.shiftKey) return;
  if (e.key === "p") {
    e.preventDefault();
    void publishPreview();
  }
});

// Click prompt indicator to cycle mode
dom.prompt.addEventListener("click", () => {
  void cycleMode();
});

// Repaint send/cancel button when input content toggles command/non-command.
dom.input.addEventListener("input", refreshInputActions);

// Auto-resize textarea
dom.input.addEventListener("input", () => {
  maintainBottomAnchorDuring(resizeTextareaToContent);
});

function resizeTextareaToContent(): void {
  dom.input.style.height = "auto";
  dom.input.style.height =
    Math.min(dom.input.scrollHeight, getInputMaxHeight()) + "px";
}

function getInputMaxHeight(): number {
  const maxHeight = Number.parseFloat(
    window.getComputedStyle(dom.input).maxHeight,
  );
  return Number.isFinite(maxHeight) ? maxHeight : Number.POSITIVE_INFINITY;
}
