// Rendering functions, theme, markdown, bash UI

import { dom, state } from "./state.ts";
import { enhanceCodeBlocks } from "./highlight.ts";
import { parseTimestamp } from "./relative-time.ts";
import { registerTaskRefRow, resolveTaskRefs } from "./task-ref-marks.ts";
import type {
  TaskRefAnchor,
  TaskRefRowInput,
  TaskRefTarget,
} from "./task-ref-marks.ts";
import type { CollaborationDeliveryState } from "../../src/shared/delivery-status.ts";

// Pure DOM helpers live in render-event.ts (single source for both main app
// and share viewer). Re-exported here for callers that want them via render.ts.
export {
  escHtml,
  renderPatchDiff,
  updateMarkdownStream,
  resetMarkdownStream,
  updateAssistantDisplay,
} from "./render-event.ts";
import {
  escHtml,
  updateMarkdownStream,
  resetMarkdownStream,
  updateAssistantDisplay,
} from "./render-event.ts";
// --- Message helpers ---

export function addMessage(role: string, text: string): HTMLDivElement {
  const el = document.createElement("div");
  el.className = `msg ${role}`;
  if (role === "user") {
    el.innerHTML = escHtml(text).replace(/\n/g, "<br>");
  } else if (role === "assistant") {
    updateAssistantDisplay(
      el,
      text,
      state.pendingFinalAnswerToolText ?? undefined,
    );
  } else {
    updateMarkdownStream(el, text);
  }
  appendMessageElement(el);
  return el;
}

export type DeliveryState = CollaborationDeliveryState;

export interface SystemMessageOptions {
  title: string;
  body?: string;
  /**
   * The tasks this row names, if any, plus the ids that place them. A row's
   * own id decides which title shape it has; the raw labels let each reference
   * be rebuilt exactly. Without a usable raw label, or when a reference cannot
   * be proven to land where its id says, nothing is marked (see
   * `resolveTaskRefs`).
   */
  taskRef?: Omit<TaskRefRowInput, "title">;
  /** The collaboration message this row projects, for live mark updates. */
  messageId?: string;
  /** Sender-side delivery state, derived at egress or sent live. */
  delivery?: DeliveryState;
}

/** Render a system message. Messages with a body use the same native
 * disclosure pattern as thinking and inbox messages; title-only messages
 * remain compact plain text. */
export function addSystemMessage({
  title,
  body,
  taskRef,
  messageId,
  delivery,
}: SystemMessageOptions): HTMLElement {
  const hasBody = body !== undefined && body.length > 0;
  const el = document.createElement(hasBody ? "details" : "div");
  el.className = `system-msg${hasBody ? " expandable" : ""}`;

  // The visible title wraps each reference that names another task, so a
  // struck-through reference never strikes the row's own wording. The spans
  // are created once and handed to the marker registry below.
  const resolved = (
    taskRef ? resolveTaskRefs({ ...taskRef, title }) : []
  ).filter(
    (target): target is TaskRefTarget & { anchor: TaskRefAnchor } =>
      target.anchor !== null,
  );
  const anchors = resolved.map((target) => target.anchor);
  let spansByAnchor: Map<TaskRefAnchor, HTMLElement>;

  let titleHost: HTMLElement;
  if (hasBody) {
    const summary = document.createElement("summary");
    const content = document.createElement("div");
    content.className = "system-msg-body";
    content.textContent = body;
    el.append(summary, content);
    spansByAnchor = fillSystemTitle(summary, title, anchors);
    titleHost = summary;
  } else {
    spansByAnchor = fillSystemTitle(el, title, anchors);
    titleHost = el;
  }
  if (messageId !== undefined) el.dataset.messageId = messageId;
  if (delivery !== undefined) titleHost.append(createDeliveryMark(delivery));

  // A naming reference is re-evaluated on every later collection change (list
  // read, title update, delete) through the id it names. The mark is
  // egress-only: nothing about it is stored.
  for (const target of resolved) {
    const span = spansByAnchor.get(target.anchor);
    if (span) registerTaskRefRow(el, span, target.taskId, target.label);
  }

  appendMessageElement(el);
  return el;
}

/**
 * Write `title` into `target`, wrapping each anchored reference in its own
 * span. Returns the span created for each anchor; an anchor that would overlap
 * one already placed stays plain text, because two references that cannot be
 * told apart must not be marked.
 */
function fillSystemTitle(
  target: HTMLElement,
  title: string,
  anchors: TaskRefAnchor[],
): Map<TaskRefAnchor, HTMLElement> {
  const spans = new Map<TaskRefAnchor, HTMLElement>();
  if (anchors.length === 0) {
    target.textContent = title;
    return spans;
  }
  let cursor = 0;
  for (const anchor of [...anchors].sort((a, b) => a.start - b.start)) {
    if (anchor.start < cursor || anchor.end > title.length) continue;
    if (anchor.start > cursor) target.append(title.slice(cursor, anchor.start));
    const span = document.createElement("span");
    span.className = "task-ref";
    span.textContent = anchor.text;
    target.append(span);
    spans.set(anchor, span);
    cursor = anchor.end;
  }
  if (cursor < title.length) target.append(title.slice(cursor));
  return spans;
}

const DELIVERY_SYMBOL: Record<DeliveryState["status"], string> = {
  queued: "⋯",
  delivered: "✓",
  failed: "✗",
};

function deliveryTooltip(delivery: DeliveryState): string {
  switch (delivery.status) {
    case "queued":
      return "Queued";
    case "delivered": {
      const at = delivery.deliveredAt
        ? new Date(delivery.deliveredAt).toLocaleString()
        : "";
      return at ? `Delivered · ${at}` : "Delivered";
    }
    case "failed":
      return delivery.failureReason
        ? `Delivery failed: ${delivery.failureReason}`
        : "Delivery failed";
  }
}

function deliveryClass(delivery: DeliveryState): string {
  if (delivery.status === "delivered") return "delivered";
  if (delivery.status === "failed") return "failed";
  return "queued";
}

function createDeliveryMark(delivery: DeliveryState): HTMLElement {
  const mark = document.createElement("span");
  mark.className = `delivery-mark ${deliveryClass(delivery)}`;
  mark.textContent = DELIVERY_SYMBOL[delivery.status];
  const tooltip = deliveryTooltip(delivery);
  mark.title = tooltip;
  mark.setAttribute("aria-label", tooltip);
  return mark;
}

/** Refresh one sender's mark after a live delivery-status event. */
export function updateDeliveryMark(
  messageId: string,
  delivery: DeliveryState,
): void {
  const rows = document.querySelectorAll<HTMLElement>(
    ".system-msg[data-message-id]",
  );
  for (const row of rows) {
    if (row.dataset.messageId !== messageId) continue;
    const current = row.querySelector(".delivery-mark");
    const next = createDeliveryMark(delivery);
    if (current) current.replaceWith(next);
    else (row.querySelector("summary") ?? row).append(next);
  }
}

export function addSystem(text: string): HTMLDivElement {
  return addSystemMessage({ title: text }) as HTMLDivElement;
}

export function finishAssistant() {
  const assistantEl = state.currentAssistantEl;
  const assistantText = state.currentAssistantText;
  const needsFinalAnswerResolution =
    (assistantEl instanceof HTMLElement &&
      assistantEl.dataset.assistantDisplay === "final-answer") ||
    state.pendingFinalAnswerToolText !== null;
  const pendingRenderToken = state.assistantRafToken;
  const hasPendingRender = pendingRenderToken != null;
  state.currentAssistantEl = null;
  state.currentAssistantText = "";
  // Cancel any pending coalesced rAF render and run one final sync render
  // so the bubble shows the LATEST accumulated text, not whatever rAF
  // happened to fire last. Capturing el+text into locals first is critical:
  // if we left this inside the `if (assistantEl)` branch below, the state
  // mutations above would have already wiped the text. See
  // public/js/events.ts:scheduleAssistantRender for the partner code.
  if (hasPendingRender) {
    if (typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(pendingRenderToken);
    }
    state.assistantRafToken = null;
  }
  if (assistantEl && (hasPendingRender || needsFinalAnswerResolution))
    updateAssistantDisplay(
      assistantEl,
      assistantText,
      state.pendingFinalAnswerToolText ?? undefined,
      true,
    );
  state.pendingFinalAnswerToolText = null;
  if (assistantEl && typeof assistantEl.querySelector === "function") {
    enhanceCodeBlocks(assistantEl);
    // Turn boundary: drop the per-block memo. The bubble is now sealed —
    // any future write into this element (e.g. agent-instructed user
    // re-render, or a foreign code path) starts from a cold cache.
    // Without this, the next updateMarkdownStream against the same element
    // would compare against the FINAL streaming cache and skip any
    // intentional reset (and dev-mode entry invariant would fire).
    resetMarkdownStream(assistantEl);
  }
}

/**
 * Cancel any pending streaming-render rAF and sync the latest text onto the
 * current assistant element WITHOUT clearing streaming state. Used by paths
 * that need to capture the live text before forcibly resetting
 * currentAssistantEl (e.g. SSE reconnect / _loadNewEventsImpl), so the
 * subsequent revert/truncate logic operates on a deterministic DOM and the
 * rAF callback can't fire later against a now-stale element.
 */
export function flushStreamingRender() {
  if (state.assistantRafToken == null) return;
  if (typeof cancelAnimationFrame === "function") {
    cancelAnimationFrame(state.assistantRafToken);
  }
  state.assistantRafToken = null;
  const el = state.currentAssistantEl;
  if (el)
    updateAssistantDisplay(
      el,
      state.currentAssistantText,
      state.pendingFinalAnswerToolText ?? undefined,
    );
}

export function finishThinking() {
  if (state.currentThinkingEl) {
    const sum = state.currentThinkingEl.querySelector("summary")!;
    sum.textContent = "⠿ thought";
    sum.classList.remove("active");
    sum.style.animation = "none";
    state.currentThinkingEl = null;
    state.currentThinkingText = "";
  }
}

/** Discard unsealed streaming preview DOM nodes (e.g. on disconnect or authoritative empty snapshot). */
export function discardAssistantPreview(): void {
  if (state.assistantRafToken != null) {
    if (typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(state.assistantRafToken);
    }
    state.assistantRafToken = null;
  }
  const el = state.currentAssistantEl;
  if (el) {
    resetMarkdownStream(el);
    el.remove();
  }
  state.currentAssistantEl = null;
  state.currentAssistantText = "";
  state.pendingFinalAnswerToolText = null;
  // Every unsealed preview goes, not only the one we still hold a reference to.
  // `finishAssistant` closes a preview without removing it (the bubble stays on
  // screen until the flush seals it), so a finished preview is unaddressable
  // here yet still claims its `(epoch, segmentId)`. Leaving it behind lets the
  // reconnect snapshot's replace branch render the same segment a second time.
  for (const stale of unsealedPreviewNodes(".msg.assistant")) {
    resetMarkdownStream(stale);
    stale.remove();
  }
}

export function discardThinkingPreview(): void {
  if (state.currentThinkingEl) {
    state.currentThinkingEl.remove();
  }
  state.currentThinkingEl = null;
  state.currentThinkingText = "";
  for (const stale of unsealedPreviewNodes(".thinking")) stale.remove();
}

/**
 * Preview nodes carrying `(epoch, segmentId)` that no persisted row has sealed
 * yet. A seal removes the attribute, so what is left is exactly the streaming
 * content that was never committed.
 */
function unsealedPreviewNodes(selector: string): HTMLElement[] {
  return Array.from(
    dom.messages.querySelectorAll<HTMLElement>(
      `${selector}[data-preview-epoch]`,
    ),
  );
}

let waitingEl: HTMLDivElement | null = null;
const SCROLL_FOLLOW_THRESHOLD = 80;

function isNearBottom(el: HTMLElement): boolean {
  return (
    el.scrollHeight - el.scrollTop - el.clientHeight < SCROLL_FOLLOW_THRESHOLD
  );
}

function updateScrollFollowState() {
  state.followMessages = isNearBottom(dom.messages);
}

dom.messages.addEventListener("scroll", updateScrollFollowState);

export function shouldFollowMessages(): boolean {
  return state.followMessages || isNearBottom(dom.messages);
}

export function appendMessageElement(
  el: HTMLElement,
  force = false,
): HTMLElement {
  // During replay, append to the offscreen fragment to avoid per-element reflow
  if (state.replayTarget) {
    state.replayTarget.appendChild(el);
    return el;
  }
  const shouldFollow = force || shouldFollowMessages();
  dom.messages.appendChild(el);
  scrollToBottom(shouldFollow);
  return el;
}

export function showWaiting() {
  hideWaiting();
  waitingEl = document.createElement("div");
  waitingEl.id = "waiting";
  waitingEl.innerHTML = '<span class="cursor">▌</span>';
  appendMessageElement(waitingEl, true);
}
export function hideWaiting() {
  if (waitingEl) {
    waitingEl.remove();
    waitingEl = null;
  }
}

let scrollRafPending = false;
let scrollRafGeneration = 0;
let bottomRepinRafPending = false;

function cancelQueuedScrollForUserIntent(): void {
  scrollRafGeneration++;
  scrollRafPending = false;
  state.followMessages = isNearBottom(dom.messages);
}

dom.messages.addEventListener("wheel", cancelQueuedScrollForUserIntent, {
  passive: true,
});
dom.messages.addEventListener("touchstart", cancelQueuedScrollForUserIntent, {
  passive: true,
});
dom.messages.addEventListener("pointerdown", cancelQueuedScrollForUserIntent);

export function scrollToBottomImmediate(force?: boolean) {
  const el = dom.messages;
  if (force || state.followMessages) {
    // Force layout before assigning scrollTop so callers that just changed
    // sibling chrome height (textarea resize) don't scroll against stale
    // flex metrics.
    void el.clientHeight;
    el.scrollTop = el.scrollHeight;
    state.followMessages = true;
    return;
  }
  state.followMessages = isNearBottom(el);
}

export function scheduleBottomRepin(force?: boolean) {
  if (!(force || state.followMessages)) {
    state.followMessages = isNearBottom(dom.messages);
    return;
  }
  scrollToBottomImmediate(true);
  if (typeof requestAnimationFrame !== "function" || bottomRepinRafPending) {
    return;
  }
  bottomRepinRafPending = true;
  requestAnimationFrame(() => {
    if (!state.followMessages) {
      bottomRepinRafPending = false;
      return;
    }
    scrollToBottomImmediate(true);
    requestAnimationFrame(() => {
      bottomRepinRafPending = false;
      if (!state.followMessages) return;
      scrollToBottomImmediate(true);
    });
  });
}

export function maintainBottomAnchorDuring(action: () => void): void {
  const shouldRepin = shouldFollowMessages();
  action();
  if (shouldRepin) scheduleBottomRepin(true);
}

export function scrollToBottom(force?: boolean) {
  const el = dom.messages;
  if (force || state.followMessages) {
    // Coalesce multiple scroll requests into a single rAF to avoid
    // redundant synchronous layout reflows (e.g. after replaying
    // thousands of events into the DOM).
    if (typeof requestAnimationFrame === "function") {
      if (!scrollRafPending) {
        scrollRafPending = true;
        const generation = ++scrollRafGeneration;
        requestAnimationFrame(() => {
          scrollRafPending = false;
          if (generation !== scrollRafGeneration) return;
          el.scrollTop = el.scrollHeight;
        });
      }
    } else {
      // JSDOM / test environment — scroll synchronously
      el.scrollTop = el.scrollHeight;
    }
    state.followMessages = true;
    return;
  }
  state.followMessages = isNearBottom(el);
}

// (escHtml is exported via the re-export at the top of this file.)

export function formatLocalTime(
  utc: string | number | null | undefined,
): string {
  if (utc === null || utc === undefined || utc === "") return "";
  // `parseTimestamp` reads the two contract shapes: unix milliseconds and
  // ISO-8601 with an explicit `Z` / offset.
  const d = parseTimestamp(utc);
  if (isNaN(d.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// --- Bash command UI ---

export function addBashBlock(command: string, running = false): HTMLDivElement {
  const el = document.createElement("div");
  el.className = "bash-block";
  el.innerHTML =
    `<span class="bash-cmd${running ? " running" : ""}">${escHtml(command)}</span>` +
    `<div class="bash-output"></div>`;
  el.querySelector(".bash-cmd")!.addEventListener("click", () => {
    const out = el.querySelector(".bash-output") as HTMLElement;
    if (out.style.display === "none") {
      out.style.display = "block";
    } else if (out.classList.contains("has-content")) {
      out.style.display = "none";
    }
  });
  appendMessageElement(el);
  if (running) state.currentBashEl = el;
  return el;
}

export function finishBash(
  el: HTMLElement | null,
  code: number | null,
  signal: string | null,
) {
  if (!el) return;
  const cmd = el.querySelector(".bash-cmd")!;
  cmd.classList.remove("running");
  let exitText = "";
  if (signal) {
    exitText = `[signal: ${signal}]`;
  } else if (code !== 0 && code != null) {
    exitText = `[exit: ${code}]`;
  }
  if (exitText) {
    const span = document.createElement("span");
    span.className = `bash-exit ${code === 0 ? "ok" : "fail"}`;
    span.textContent = exitText;
    cmd.after(span);
  }
  if (el === state.currentBashEl) state.currentBashEl = null;
}
