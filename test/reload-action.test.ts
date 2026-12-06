import assert from "node:assert/strict";
import { after, before, beforeEach, it } from "node:test";
import { resetState, setupDOM, teardownDOM } from "./frontend-setup.ts";

let state: typeof import("../public/js/state.ts").state;
let dom: typeof import("../public/js/state.ts").dom;
let events: typeof import("../public/js/events.ts");
let reload: typeof import("../public/js/reload-action.ts");

before(async () => {
  setupDOM();
  ({ state, dom } = await import("../public/js/state.ts"));
  events = await import("../public/js/events.ts");
  reload = await import("../public/js/reload-action.ts");
});
after(() => {
  teardownDOM();
});
beforeEach(() => {
  resetState(state, dom);
});

function lines(): string[] {
  return [...dom.messages.children].map((row) => row.textContent);
}

it("keeps SSE failure silent so HTTP failure writes exactly once", async () => {
  globalThis.fetch = async () =>
    new Response('{"error":"agent crashed"}', {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  state.taskId = "a";
  state.taskAgentId = "mock";
  state.agentReloading = true;
  state.agentReloadingAgentId = "mock";
  state.busy = true;
  events.handleEvent({
    type: "agent_reloading_failed",
    agentId: "mock",
    error: "agent crashed",
  });
  reload.reloadCurrentAgent();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(state.busy, false);
  assert.equal(
    lines().filter((line) => line.includes("agent crashed")).length,
    1,
  );
});

it("does not write Task A's delayed result into Task B", async () => {
  let resolve!: (response: Response) => void;
  globalThis.fetch = () =>
    new Promise((done) => {
      resolve = done;
    });
  state.taskId = "a";
  reload.reloadCurrentAgent();
  state.taskId = "b";
  resolve(
    new Response(
      '{"ok":true,"agents":[{"agentId":"mock","name":"mock-acp","version":"1.2.3"}]}',
      { status: 200 },
    ),
  );
  await new Promise((done) => setTimeout(done, 0));
  assert.equal(
    lines().some((line) => line.includes("mock-acp 1.2.3 reloaded.")),
    false,
  );

  state.taskId = "a";
  globalThis.fetch = async () =>
    new Response(
      '{"ok":true,"agents":[{"agentId":"mock","name":"mock-acp","version":"1.2.3"}]}',
      { status: 200 },
    );
  reload.reloadCurrentAgent();
  await new Promise((done) => setTimeout(done, 0));
  assert.equal(
    lines().filter((line) => line.includes("mock-acp 1.2.3 reloaded.")).length,
    1,
  );
});
