import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { AgentBridge } from "../src/bridge.ts";
import { AgentRegistry } from "../src/agent-registry.ts";
import { CapabilityStore } from "../src/mcp/capability.ts";
import { createMcpSessionCapabilities } from "../src/mcp/server.ts";
import { ExecutionAuthority } from "../src/execution-authority.ts";
import { SseManager } from "../src/sse-manager.ts";
import { Store } from "../src/store/index.ts";
import { TaskStateManager } from "../src/task-state.ts";
import { TaskManager, type TaskManagerOptions } from "../src/task/index.ts";
import { createTestRequestHandler as createRequestHandler } from "./fixtures.ts";

/** `POST /api/v1/tasks/:id/clear` is the operator's resort when a task's
 * binding agent is gone: it must take the task over onto a configured agent,
 * leave the rotation record, and never start the removed agent. */

const FIXTURE = fileURLToPath(
  new URL("./fixtures/multi-agent-acp-agent.ts", import.meta.url),
);

function request(
  port: number,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path,
        method,
        headers: data
          ? {
              "Content-Type": "application/json",
              "Content-Length": Buffer.byteLength(data),
            }
          : {},
      },
      (res) => {
        let text = "";
        res.on("data", (chunk: Buffer) => {
          text += chunk.toString();
        });
        res.on("end", () => {
          resolve({
            status: res.statusCode!,
            json: text ? (JSON.parse(text) as Record<string, unknown>) : {},
          });
        });
      },
    );
    req.on("error", reject);
    if (data) req.write(data);
    req.end();
  });
}

describe("clear onto another agent", () => {
  let dir: string;
  let store: Store;
  let tasks: TaskManager;
  let registry: AgentRegistry;
  let server: http.Server;
  let port: number;
  let callsPath: string;

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), "webagent-clear-rescue-"));
    callsPath = join(dir, "agent-a.calls.jsonl");
    writeFileSync(callsPath, "");
    store = new Store(dir);
    store.ensureRootTask(dir);
    const authority = new ExecutionAuthority();
    // Only agent-a is still configured: "agent-b" has been removed.
    registry = new AgentRegistry({
      // "agent-dead" is configured but its transport cannot be created: a
      // start failure after every configuration check has passed.
      agents: {
        "agent-a": { cmd: "configured" },
        "agent-dead": { cmd: "dead" },
      },
      defaultAgentId: "agent-a",
      createTransport: (agentId) => {
        if (agentId === "agent-dead") throw new Error("spawn failed: ENOENT");
        return new AgentBridge(
          `${process.execPath} --experimental-strip-types ${FIXTURE} ${agentId}-session ${callsPath}`,
          store.sessionView(agentId),
          agentId,
        );
      },
    });
    const options: TaskManagerOptions = {
      store,
      defaultCwd: dir,
      dataDir: dir,
      sessionCapabilities: createMcpSessionCapabilities(
        new CapabilityStore(),
        "http://127.0.0.1:6800",
      ),
      state: new TaskStateManager(),
      authority,
      agents: registry,
    };
    tasks = new TaskManager(options);
    const handler = createRequestHandler({
      attachmentSecret: Buffer.alloc(32, 7),
      store,
      tasks,
      sseManager: Object.assign(new SseManager(), { broadcast() {} }),
      publicDir: join(dir, "public"),
      dataDir: dir,
      limits: { bash_output: 1024, image_upload: 1024 },
    });
    server = http.createServer(handler);
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    port = (server.address() as AddressInfo).port;
  });

  after(async () => {
    await new Promise<void>((resolve) =>
      server.close(() => {
        resolve();
      }),
    );
    tasks.dispose();
    await registry.shutdownAll();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function calls(): Array<{ method: string }> {
    return readFileSync(callsPath, "utf8")
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as { method: string });
  }

  it("takes a task over from a removed agent and leaves the rotation record", async () => {
    // The task is bound to an agent this process no longer has.
    store.createTask("rescued", dir, "auto", "agent-b", "agent-b-session");
    store.saveEvent(
      "rescued",
      "user_message",
      { text: "history must survive" },
      { from_ref: "user" },
    );
    tasks.liveTasks.add("rescued");

    const cleared = await request(port, "POST", "/api/v1/tasks/rescued/clear", {
      agentId: "agent-a",
    });

    assert.equal(cleared.status, 200);
    assert.equal(store.getBindingAgent("rescued"), "agent-a");
    assert.equal(cleared.json.agentId, "agent-a");

    // The rotation is recorded, and the history is the same history: nothing
    // was replayed into the new execution.
    const events = store.getEvents("rescued");
    const rotation = events.find(
      (event) =>
        event.type === "system_message" &&
        JSON.parse(event.data).kind === "agent_rotation",
    );
    assert.ok(rotation);
    const data = JSON.parse(rotation.data) as Record<string, unknown>;
    assert.equal(data.reason, "explicit_clear");
    assert.equal(data.fromAgent, "agent-b");
    assert.equal(data.toAgent, "agent-a");
    assert.equal(
      events.filter((event) => event.type === "user_message").length,
      1,
    );

    // The replacement is a brand-new ACP session on agent-a; the removed
    // agent was never started.
    assert.equal(
      calls().filter((call) => call.method === "new").length,
      1,
      "exactly one session was created, on the configured agent",
    );
  });

  it("returns a Root carried by another agent without resolving it", async () => {
    const callsBefore = calls().length;
    // Bootstrap resumes the default agent's latest task, so start from a state
    // where that agent carries nothing.
    for (const task of store.listTasks({ agentId: "agent-a" })) {
      if (task.id === store.rootTaskId) continue;
      await tasks.deleteTask(undefined, task.id);
    }
    // The workspace Root is real and has a real execution, but on an agent this
    // process no longer configures. Bootstrap must return its metadata instead
    // of materializing anything on the default agent.
    store.attachAgentSession(store.rootTaskId, "agent-b", "b-root-session");

    const boot = await request(port, "POST", "/api/v1/tasks/bootstrap");
    assert.equal(boot.status, 200);
    const body = boot.json as { id: string; agentId: string };
    assert.equal(body.id, store.rootTaskId);
    assert.equal(body.agentId, "agent-b");
    // Nothing was started for the default agent by a read.
    assert.equal(calls().length, callsBefore);
    // The binding was not moved.
    assert.equal(store.getBindingAgent(store.rootTaskId), "agent-b");
    assert.equal(store.getAgentSessionId(store.rootTaskId), "b-root-session");

    // An exit's replacement Root holds an empty slot, which *is* a
    // materialization request.
    store.replaceRoot(store.rootTaskId);
    const afterReset = await request(port, "POST", "/api/v1/tasks/bootstrap");
    assert.equal(afterReset.status, 200);
    assert.equal(store.getBindingAgent(store.rootTaskId), "agent-a");
    assert.equal(
      calls()
        .slice(callsBefore)
        .filter((call) => call.method === "new").length,
      1,
    );
  });

  it("serves snapshot and detail for a task with no live transport", async () => {
    // Bound to a removed agent, and no process has been started for anyone:
    // these are reads, and they must not resolve an execution first.
    store.createTask("offline", dir, "auto", "agent-b", "b-session");
    const snapshot = await request(
      port,
      "GET",
      "/api/v1/tasks/offline/snapshot",
    );
    assert.equal(snapshot.status, 200);
    const detail = await request(port, "GET", "/api/v1/tasks/offline");
    assert.equal(detail.status, 200);
    assert.equal(detail.json.agentId, "agent-b");
    const events = await request(port, "GET", "/api/v1/tasks/offline/events");
    assert.equal(events.status, 200);
  });

  it("refuses an agent that is not configured", async () => {
    store.createTask("still-bound", dir, "auto", "agent-a", "a-session");
    const cleared = await request(
      port,
      "POST",
      "/api/v1/tasks/still-bound/clear",
      { agentId: "agent-b" },
    );
    assert.equal(cleared.status, 400);
    assert.match(String(cleared.json.error), /not configured/);
    assert.equal(store.getBindingAgent("still-bound"), "agent-a");
  });

  it("refuses an explicit agent id that is not a string", async () => {
    const cleared = await request(
      port,
      "POST",
      "/api/v1/tasks/still-bound/clear",
      { agentId: 7 },
    );
    assert.equal(cleared.status, 400);
    assert.match(String(cleared.json.error), /agentId must be a string/);
  });

  it("names the agent it tried when the clear target cannot start", async () => {
    store.createTask(
      "unstartable",
      dir,
      "auto",
      "agent-a",
      "unstartable-session",
    );
    const res = await request(port, "POST", "/api/v1/tasks/unstartable/clear", {
      agentId: "agent-dead",
    });
    assert.equal(res.status, 503);
    assert.match(String(res.json.error), /Agent agent-dead is not available/);
    // A caller may not know the target (a clear without `agentId` inherits),
    // so the response names the agent it really tried.
    assert.equal(res.json.agentId, "agent-dead");
  });

  it("defaults to the task's own agent when no agent id is given", async () => {
    const cleared = await request(
      port,
      "POST",
      "/api/v1/tasks/still-bound/clear",
      {},
    );
    assert.equal(cleared.status, 200);
    assert.equal(store.getBindingAgent("still-bound"), "agent-a");
  });
});
