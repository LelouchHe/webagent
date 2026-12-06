import { addSystem } from "./render.ts";
import { state } from "./state.ts";

let pending:
  | {
      token: symbol;
      taskId: string | null;
      agentId: string | null;
      eventCompleted: boolean;
      httpCompleted: boolean;
    }
  | undefined;
let expiry: ReturnType<typeof setTimeout> | undefined;

function clearPending(): void {
  pending = undefined;
  if (expiry !== undefined) clearTimeout(expiry);
  expiry = undefined;
}

export function beginReloadFeedback(taskId: string | null): symbol {
  clearPending();
  const token = Symbol("reload-feedback");
  pending = {
    token,
    taskId,
    agentId: state.taskAgentId,
    eventCompleted: false,
    httpCompleted: false,
  };
  return token;
}

export function finishReloadFeedbackFromHttp(token: symbol): void {
  const reload = pending;
  if (reload?.token !== token) return;
  reload.httpCompleted = true;
  if (reload.eventCompleted) {
    clearPending();
    return;
  }
  if (state.taskId === reload.taskId) {
    addSystem("Agent reloaded.");
  }
  expiry = setTimeout(clearPending, 10_000);
}

export function finishReloadFeedbackFromEvent(agentId: string): boolean {
  const reload = pending;
  if (reload?.agentId === agentId && state.taskId === reload.taskId) {
    if (reload.httpCompleted) {
      clearPending();
      return false;
    }
    reload.eventCompleted = true;
  }
  return true;
}

export function noteAgentReloadStart(agentId: string): void {
  if (pending?.httpCompleted && pending.agentId === agentId) {
    clearPending();
  }
}

export function cancelReloadFeedback(token: symbol): boolean {
  if (pending?.token !== token) return false;
  const report = state.taskId === pending.taskId;
  clearPending();
  return report;
}
