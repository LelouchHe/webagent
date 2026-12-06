import assert from "node:assert/strict";
import { after, before, it } from "node:test";
import { setupDOM, teardownDOM } from "./frontend-setup.ts";

let state: typeof import("../public/js/state.ts").state;
let dom: typeof import("../public/js/state.ts").dom;
let feedback: typeof import("../public/js/reload-feedback.ts");

before(async () => {
  setupDOM();
  ({ state, dom } = await import("../public/js/state.ts"));
  feedback = await import("../public/js/reload-feedback.ts");
});

after(() => {
  teardownDOM();
});

it("does not let an older HTTP reload complete newer feedback", () => {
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
