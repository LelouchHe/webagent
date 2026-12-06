import assert from "node:assert/strict";
import { after, before, it } from "node:test";
import { setupDOM, teardownDOM, resetState } from "./frontend-setup.ts";

let state: typeof import("../public/js/state.ts").state;
let dom: typeof import("../public/js/state.ts").dom;
let feedback: typeof import("../public/js/reload-feedback.ts");
let events: typeof import("../public/js/events.ts");

before(async () => {
  setupDOM();
  ({ state, dom } = await import("../public/js/state.ts"));
  feedback = await import("../public/js/reload-feedback.ts");
  events = await import("../public/js/events.ts");
});

after(() => {
  teardownDOM();
});

it("does not let an older HTTP reload complete newer feedback", () => {
  resetState(state, dom);
  state.taskId = "task-a";
  const older = feedback.beginReloadFeedback("task-a");
  state.taskId = "task-b";
  const newer = feedback.beginReloadFeedback("task-b");
  const beforeCount = dom.messages.children.length;

  feedback.finishReloadFeedbackFromHttp(older);
  assert.equal(feedback.cancelReloadFeedback(older), false);
  assert.equal(dom.messages.children.length, beforeCount);
  feedback.finishReloadFeedbackFromHttp(newer);
  assert.match(dom.messages.textContent, /Agent reloaded/);
});

function reloadTextCount(): number {
  return [...dom.messages.children].filter((element) =>
    element.textContent.toLowerCase().includes("reloaded"),
  ).length;
}

it("deduplicates HTTP-first reload completion while observers still see it", () => {
  resetState(state, dom);
  state.taskId = "task-a";
  state.taskAgentId = "agent-a";
  const token = feedback.beginReloadFeedback("task-a");
  feedback.finishReloadFeedbackFromHttp(token);
  events.handleEvent({ type: "agent_reloading", agentId: "agent-a" });
  events.handleEvent({
    type: "connected",
    agentId: "agent-a",
    agent: { name: "agent-a", version: "1" },
    configOptions: [],
  });
  assert.equal(reloadTextCount(), 1);
  assert.equal(state.agentReloading, false);
  assert.equal(state.busy, false);

  resetState(state, dom);
  state.taskId = "observer";
  state.taskAgentId = "agent-b";
  events.handleEvent({ type: "agent_reloading", agentId: "agent-b" });
  events.handleEvent({
    type: "connected",
    agentId: "agent-b",
    agent: { name: "agent-b", version: "1" },
    configOptions: [],
  });
  assert.equal(reloadTextCount(), 1);
});

it("deduplicates event-first reload completion", () => {
  resetState(state, dom);
  state.taskId = "task-a";
  state.taskAgentId = "agent-a";
  const token = feedback.beginReloadFeedback("task-a");
  events.handleEvent({ type: "agent_reloading", agentId: "agent-a" });
  events.handleEvent({
    type: "connected",
    agentId: "agent-a",
    agent: { name: "agent-a", version: "1" },
    configOptions: [],
  });
  feedback.finishReloadFeedbackFromHttp(token);
  assert.equal(reloadTextCount(), 1);
});

it("does not let HTTP-only feedback swallow a later reload after reconnect", () => {
  resetState(state, dom);
  state.taskId = "task-a";
  state.taskAgentId = "agent-a";
  const first = feedback.beginReloadFeedback("task-a");
  feedback.finishReloadFeedbackFromHttp(first);
  assert.equal(reloadTextCount(), 1);

  feedback.invalidateReloadFeedback();
  resetState(state, dom);
  state.taskId = "task-a";
  state.taskAgentId = "agent-a";
  events.handleEvent({ type: "agent_reloading", agentId: "agent-a" });
  events.handleEvent({
    type: "connected",
    agentId: "agent-a",
    agent: { name: "agent-a", version: "2" },
    configOptions: [],
  });
  assert.equal(reloadTextCount(), 1);
});
