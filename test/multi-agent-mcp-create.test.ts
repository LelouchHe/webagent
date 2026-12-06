import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { executionSchema } from "./fixtures/profiled-agent.ts";

import {
  AGENT_A,
  AGENT_B,
  AGENT_C,
  SCHEMA_A,
  SCHEMA_B,
  callTool,
  createdRecords,
  createdTaskId,
  parentOnA as createParentOnA,
  recordFields,
  rpc,
  startHarness,
  toolErrorText,
  toolResult,
  type Harness,
} from "./fixtures/mcp-multi-agent-harness.ts";

/**
 * Acceptance for `task_create(agent: …)`.
 *
 * Every case assembles the production host, the production endpoint and the
 * real REST handler over a real store, generation ledger and task runtime, with
 * one distinguishable transport per configured agent. A stand-in for the
 * authority or the config validation would prove nothing about the wiring,
 * which is exactly the failure mode this file exists to catch.
 *
 * Cross-agent cases are behavioural proofs: a single-agent deployment cannot
 * reach them. The same-agent cases at the end are regression defences. The
 * collaboration loop those children participate in is covered by
 * `multi-agent-mcp-collaboration.test.ts`.
 */

const A = AGENT_A;
const B = AGENT_B;
const C = AGENT_C;

describe("task_create with an explicit agent", () => {
  let harness: Harness;

  afterEach(async () => {
    await harness.close();
  });

  async function parentOnA(): Promise<{ taskId: string; token: string }> {
    return createParentOnA(harness);
  }

  it("routes REST and MCP through the same create command", async () => {
    harness = await startHarness({
      agents: [{ id: A, schema: SCHEMA_A }],
    });
    const parent = await parentOnA();

    const rest = await harness.request("POST", "/api/v1/tasks", {
      cwd: harness.dir,
      parentId: parent.taskId,
      title: "REST child",
    });
    assert.equal(rest.status, 201);

    const mcp = await callTool(harness, parent.token, "task_create", {
      title: "MCP child",
    });
    assert.equal(toolResult(mcp.json).isError, undefined);

    assert.deepEqual(harness.createCalls, ["user", "agent"]);
  });

  it("creates the child on B, sessions included, and records exactly one row", async () => {
    harness = await startHarness({
      agents: [
        { id: A, schema: SCHEMA_A },
        { id: B, schema: SCHEMA_B },
      ],
    });
    mkdirSync(join(harness.dir, "nested", "work"), { recursive: true });
    const parent = await parentOnA();
    const sessionsBefore = {
      a: harness.agents[A].newSessions.length,
      b: harness.agents[B].newSessions.length,
    };

    const call = await callTool(harness, parent.token, "task_create", {
      title: "child on b",
      cwd: "nested/work",
      agent: B,
    });
    assert.equal(toolResult(call.json).isError, undefined);
    const childId = createdTaskId(call.json);

    // Exactly one session for the new child, on the target agent only. The
    // parent's agent was not asked to start anything for it.
    assert.equal(
      harness.agents[B].newSessions.length,
      sessionsBefore.b + 1,
      "the target agent must create exactly one session",
    );
    assert.equal(
      harness.agents[A].newSessions.length,
      sessionsBefore.a,
      "the source agent must not create a session for the child",
    );
    assert.equal(harness.store.getBindingAgent(childId), B);
    assert.equal(
      harness.store.getAgentSessionId(childId),
      `${B}-session-1`,
      "the child's session belongs to the target agent",
    );
    // A relative cwd still resolves against the parent's cwd.
    assert.equal(
      harness.store.getTask(childId)?.cwd,
      join(harness.dir, "nested", "work"),
    );
    // The parent's execution was not rewritten to make this happen.
    assert.equal(harness.store.getBindingAgent(parent.taskId), A);

    const records = createdRecords(harness.store, parent.taskId);
    assert.equal(records.length, 1, "exactly one creation record");
    const fields = recordFields(String(records[0].body));
    assert.deepEqual(
      [...fields.keys()],
      ["Task ID", "agent", "cwd", "model", "thinking"],
    );
    assert.equal(fields.get("Task ID"), childId);
    assert.equal(fields.get("agent"), B);
    // Cross-agent without a request: the target's own current values, not the
    // source's and not `inherited`.
    assert.equal(fields.get("model"), "model-b2");
    assert.equal(fields.get("thinking"), "high");
  });

  it("resolves the three agent arguments to three different bindings", async () => {
    harness = await startHarness({
      agents: [
        { id: A, schema: SCHEMA_A },
        { id: B, schema: SCHEMA_B },
        { id: C, schema: SCHEMA_A },
      ],
    });
    const parent = await parentOnA();

    const inherited = await callTool(harness, parent.token, "task_create", {
      title: "inherit",
    });
    const inheritedId = createdTaskId(inherited.json);
    assert.equal(harness.store.getBindingAgent(inheritedId), A);

    const same = await callTool(harness, parent.token, "task_create", {
      title: "same agent",
      agent: A,
    });
    const sameId = createdTaskId(same.json);
    assert.equal(harness.store.getBindingAgent(sameId), A);

    const third = await callTool(harness, parent.token, "task_create", {
      title: "third agent",
      agent: C,
    });
    const thirdId = createdTaskId(third.json);
    assert.equal(harness.store.getBindingAgent(thirdId), C);
    assert.equal(harness.agents[C].newSessions.length, 1);
    assert.equal(harness.agents[B].newSessions.length, 0);
  });

  it("applies an explicit model on the target and reflects it everywhere", async () => {
    harness = await startHarness({
      agents: [
        { id: A, schema: SCHEMA_A },
        { id: B, schema: SCHEMA_B },
      ],
    });
    const parent = await parentOnA();

    const call = await callTool(harness, parent.token, "task_create", {
      title: "explicit model",
      agent: B,
      // Legal on B, and deliberately not B's default.
      model: "model-a",
    });
    assert.equal(toolResult(call.json).isError, undefined);
    const childId = createdTaskId(call.json);

    const row = harness.store.getTask(childId);
    assert.equal(row?.model, "model-a");
    assert.equal(harness.store.getBindingAgent(childId), B);
    // The target session really holds the value: this is the mock's state, not
    // a value echo.
    assert.ok(
      harness.agents[B].configWrites.some(
        (write) => write.taskId === childId && write.value === "model-a",
      ),
    );
    // The read face a client activates with reports the same value.
    const detail = await harness.request("GET", `/api/v1/tasks/${childId}`);
    assert.equal(detail.status, 200);
    assert.equal(detail.json.model, "model-a");
    assert.equal(detail.json.agentId, B);

    const records = createdRecords(harness.store, parent.taskId);
    assert.equal(records.length, 1);
    const fields = recordFields(String(records[0].body));
    assert.equal(fields.get("model"), "model-a");
    assert.equal(fields.get("thinking"), "high");
    assert.equal(fields.get("agent"), B);
  });

  it("applies REST model/thinking overrides and rejects invalid ones with a 400 [behavior proof]", async () => {
    // A hub forwards remote overrides to the owner's REST create, so REST must
    // apply them like MCP does and report an invalid value as a client error.
    harness = await startHarness({
      agents: [
        { id: A, schema: SCHEMA_A },
        { id: B, schema: SCHEMA_B },
      ],
    });
    const parent = await parentOnA();

    const ok = await harness.request("POST", "/api/v1/tasks", {
      cwd: harness.dir,
      parentId: parent.taskId,
      title: "REST explicit model",
      agentId: B,
      model: "model-a",
    });
    assert.equal(ok.status, 201);
    assert.equal(ok.json.model, "model-a");
    assert.equal(harness.store.getTask(String(ok.json.id))?.model, "model-a");

    const tasksBefore = harness.store.listTasks().map((task) => task.id);
    const bad = await harness.request("POST", "/api/v1/tasks", {
      cwd: harness.dir,
      parentId: parent.taskId,
      title: "REST invalid model",
      agentId: B,
      model: "no-such-model",
    });
    assert.equal(bad.status, 400);
    assert.equal(bad.json.code, "invalid_config_value");
    assert.equal(bad.json.logicalId, "model");
    assert.ok(Array.isArray(bad.json.supportedValues));
    assert.ok((bad.json.supportedValues as string[]).includes("model-a"));
    assert.deepEqual(
      harness.store.listTasks().map((task) => task.id),
      tasksBefore,
      "a rejected override must not leave a task row",
    );
  });

  it("reports the failing session's candidates and leaves nothing behind", async () => {
    harness = await startHarness({
      agents: [
        { id: A, schema: SCHEMA_A },
        {
          id: B,
          // The second B session reports nothing at all, while B's cache still
          // holds the schema its first session reported.
          schema: SCHEMA_B,
          newSessionSchema: (index) => (index === 1 ? SCHEMA_B : []),
        },
      ],
    });
    const parent = await parentOnA();
    // Warm B's agent-level cache with a legal session.
    const warm = await callTool(harness, parent.token, "task_create", {
      title: "warm b",
      agent: B,
    });
    createdTaskId(warm.json);
    assert.ok(harness.tasks.configOptionsFor(B).length > 0);

    const recordsBefore = createdRecords(harness.store, parent.taskId).length;
    const tasksBefore = harness.store.listTasks().map((task) => task.id);
    const mintedBefore = harness.minted.length;

    const call = await callTool(harness, parent.token, "task_create", {
      title: "unsupported on b",
      agent: B,
      model: "model-b2",
    });
    const error = toolErrorText(call.json);
    assert.match(error, /unsupported_config:model/);
    // The report is this session's truth, not the cache's stale list.
    assert.match(error, /did not report that option/);
    assert.equal(
      error.includes("model-a"),
      false,
      `a stale cached candidate must not be offered: ${error}`,
    );
    assert.equal(
      error.includes("Candidates:"),
      false,
      "an unreported option offers no values at all",
    );
    assert.match(error, /Omit model to use the target's default/);

    // No residual task row, no creation record, no valid capability.
    assert.deepEqual(
      harness.store.listTasks().map((task) => task.id),
      tasksBefore,
      "a failed create must not leave a task row",
    );
    assert.equal(
      createdRecords(harness.store, parent.taskId).length,
      recordsBefore,
      "a failed create must not write a creation record",
    );
    const childTokens = harness.minted.slice(mintedBefore);
    assert.ok(childTokens.length > 0, "the failed creation minted a token");
    for (const entry of childTokens) {
      assert.equal(
        harness.capabilities.resolve(entry.token),
        null,
        "the failed creation's capability must be revoked",
      );
    }
  });

  it("lists a small candidate set", async () => {
    harness = await startHarness({
      agents: [
        { id: A, schema: SCHEMA_A },
        { id: B, schema: SCHEMA_B },
      ],
    });
    const parent = await parentOnA();

    const small = await callTool(harness, parent.token, "task_create", {
      title: "bad thinking",
      agent: B,
      thinking: "extreme",
    });
    const smallError = toolErrorText(small.json);
    assert.match(smallError, /invalid_config_value:thinking/);
    // `thinking` normally reports a handful, so the values themselves are the
    // useful answer.
    assert.match(smallError, /Candidates: low, medium, high\./);
    assert.match(smallError, /Current value: high\./);
    assert.match(smallError, /Omit thinking to use the target's default/);
  });

  it("bounds a wide candidate list to a count and the current value", async () => {
    harness = await startHarness({
      agents: [
        { id: A, schema: SCHEMA_A },
        {
          id: B,
          schema: executionSchema({
            model: {
              current: "model-g",
              options: [
                "model-a",
                "model-b",
                "model-c",
                "model-d",
                "model-e",
                "model-f",
                "model-g",
              ],
            },
            mode: { current: "agent", options: ["agent"] },
            reasoning: { current: "high", options: ["low", "high"] },
          }),
        },
      ],
    });
    const parent = await parentOnA();

    const large = await callTool(harness, parent.token, "task_create", {
      title: "wide model list",
      agent: B,
      model: "nope",
    });
    const largeError = toolErrorText(large.json);
    assert.match(largeError, /invalid_config_value:model/);
    assert.match(largeError, /reports 7 candidate values/);
    assert.match(largeError, /Current value: model-g/);
    assert.equal(
      largeError.includes("model-d"),
      false,
      "a wide list must not be enumerated",
    );
    assert.match(
      largeError,
      /Omit model to use the target's default, or ask the user/,
    );
  });

  it("cleans the task when the model applies and the thinking value fails", async () => {
    harness = await startHarness({
      agents: [
        { id: A, schema: SCHEMA_A },
        {
          id: B,
          schema: executionSchema({
            model: { current: "model-b2", options: ["model-a", "model-b2"] },
            mode: { current: "agent", options: ["agent"] },
            // No `high`: the model write succeeds and the next value fails.
            reasoning: { current: "medium", options: ["low", "medium"] },
          }),
        },
      ],
    });
    const parent = await parentOnA();
    const recordsBefore = createdRecords(harness.store, parent.taskId).length;
    const tasksBefore = harness.store.listTasks().map((task) => task.id);
    const mintedBefore = harness.minted.length;

    const call = await callTool(harness, parent.token, "task_create", {
      title: "model then thinking",
      agent: B,
      model: "model-a",
      thinking: "high",
    });
    const error = toolErrorText(call.json);
    assert.match(error, /invalid_config_value:thinking/);
    assert.match(error, /Candidates: low, medium\./);
    // The accepted model write really had happened before the failure, so the
    // cleanup is proven rather than assumed to be atomic.
    assert.ok(
      harness.agents[B].configWrites.some((write) => write.value === "model-a"),
      "the model override must have reached the target before thinking failed",
    );
    assert.deepEqual(
      harness.store.listTasks().map((task) => task.id),
      tasksBefore,
    );
    assert.equal(
      createdRecords(harness.store, parent.taskId).length,
      recordsBefore,
    );
    for (const entry of harness.minted.slice(mintedBefore)) {
      assert.equal(harness.capabilities.resolve(entry.token), null);
    }
  });

  it("reports an unconfigured agent without listing the configured ones", async () => {
    harness = await startHarness({
      agents: [
        { id: A, schema: SCHEMA_A },
        { id: B, schema: SCHEMA_B },
      ],
    });
    const parent = await parentOnA();
    const tasksBefore = harness.store.listTasks().map((task) => task.id);

    const call = await callTool(harness, parent.token, "task_create", {
      title: "nowhere",
      agent: "agent-z",
    });
    const error = toolErrorText(call.json);
    assert.match(error, /Agent "agent-z" is not configured/);
    assert.match(
      error,
      /Omit `agent` to create the Task on this Task's agent\./,
    );
    // The id list belongs in the tool description; repeating it here is noise.
    assert.equal(error.includes(A), false, `must not list agents: ${error}`);
    assert.equal(error.includes(B), false, `must not list agents: ${error}`);
    assert.deepEqual(
      harness.store.listTasks().map((task) => task.id),
      tasksBefore,
    );
  });

  it("reports a refused session creation and leaves nothing behind", async () => {
    harness = await startHarness({
      agents: [
        { id: A, schema: SCHEMA_A },
        { id: B, schema: SCHEMA_B, failNewSession: true },
      ],
    });
    const parent = await parentOnA();
    const tasksBefore = harness.store.listTasks().map((task) => task.id);
    const recordsBefore = createdRecords(harness.store, parent.taskId).length;
    const mintedBefore = harness.minted.length;

    const call = await callTool(harness, parent.token, "task_create", {
      title: "no session",
      agent: B,
    });
    assert.equal(toolResult(call.json).isError, true);
    assert.match(toolErrorText(call.json), /session creation refused/);

    // Starting is not creating: nothing was persisted, recorded, or left with
    // a usable capability.
    assert.deepEqual(
      harness.store.listTasks().map((task) => task.id),
      tasksBefore,
      "a refused session must not leave a task row",
    );
    assert.equal(
      createdRecords(harness.store, parent.taskId).length,
      recordsBefore,
      "a refused session must not write a creation record",
    );
    const childTokens = harness.minted.slice(mintedBefore);
    assert.ok(childTokens.length > 0, "the failed creation minted a token");
    for (const entry of childTokens) {
      assert.equal(harness.capabilities.resolve(entry.token), null);
    }
  });

  it("reports the real start failure and still offers omission", async () => {
    harness = await startHarness({
      agents: [
        { id: A, schema: SCHEMA_A },
        { id: B, schema: SCHEMA_B },
      ],
      configured: [A, B, C],
      startFailures: { [C]: "handshake timed out" },
    });
    const parent = await parentOnA();

    const call = await callTool(harness, parent.token, "task_create", {
      title: "unstartable",
      agent: C,
    });
    const error = toolErrorText(call.json);
    assert.match(error, /Agent "agent-c" is configured but could not start/);
    assert.match(error, /handshake timed out/);
    assert.match(
      error,
      /Omit `agent` to create the Task on this Task's agent\./,
    );
  });

  it("refuses an in-flight rotation on the explicit-agent path", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reachedResolve!: () => void;
    const resolving = new Promise<void>((resolve) => {
      reachedResolve = resolve;
    });
    harness = await startHarness({
      agents: [
        { id: A, schema: SCHEMA_A },
        { id: B, schema: SCHEMA_B },
      ],
      resolveHooks: {
        [B]: async () => {
          reachedResolve();
          await gate;
        },
      },
    });
    const parent = await parentOnA();
    const tasksBefore = harness.store.listTasks().map((task) => task.id);

    // The target start is the await; a rotation of the caller lands inside it.
    const pending = callTool(harness, parent.token, "task_create", {
      title: "after rotation",
      agent: B,
    });
    await resolving;
    await harness.tasks.clearTask(harness.agents[A].bridge, parent.taskId);
    release();

    const refused = await pending;
    assert.equal(refused.status, 200, "the tool call itself is answered");
    assert.equal(toolResult(refused.json).isError, true);
    assert.match(toolErrorText(refused.json), /execution_replaced/);
    assert.deepEqual(
      harness.store.listTasks().map((task) => task.id),
      tasksBefore,
      "the refused call must not leave a task behind",
    );
    assert.equal(
      harness.agents[B].newSessions.length,
      0,
      "the refused call must not create a session on the target",
    );
  });

  it("refuses a token from an older generation", async () => {
    harness = await startHarness({
      agents: [
        { id: A, schema: SCHEMA_A },
        { id: B, schema: SCHEMA_B },
      ],
    });
    const parent = await parentOnA();
    const tasksBefore = harness.store.listTasks().map((task) => task.id);

    // A token minted for a generation that is not (and never was) current: the
    // capability is valid, so the gate admits it, but the write is refused.
    const stale = harness.capabilities.mint(parent.taskId, A, 0);
    const call = await callTool(harness, stale, "task_create", {
      title: "stale token",
      agent: B,
    });
    assert.equal(toolResult(call.json).isError, true);
    assert.match(toolErrorText(call.json), /execution_replaced/);
    assert.deepEqual(
      harness.store.listTasks().map((task) => task.id),
      tasksBefore,
    );
    assert.equal(harness.agents[B].newSessions.length, 0);
  });

  it("keeps the entry-level rejection a 401, not a tool error", async () => {
    harness = await startHarness({
      agents: [
        { id: A, schema: SCHEMA_A },
        { id: B, schema: SCHEMA_B },
      ],
    });
    const parent = await parentOnA();

    // Revoked at the protocol boundary: the request never reaches a tool, no
    // matter which `agent` it names.
    const unknown = await callTool(
      harness,
      "mcp_not-a-real-token",
      "task_create",
      {
        title: "unknown capability",
        agent: B,
      },
    );
    assert.equal(unknown.status, 401);

    harness.capabilities.revoke(parent.token);
    const revoked = await callTool(harness, parent.token, "task_create", {
      title: "revoked capability",
      agent: B,
    });
    assert.equal(revoked.status, 401);
  });

  it("points to directory discovery tools without embedding configured agent names", async () => {
    harness = await startHarness({
      agents: [
        { id: A, schema: SCHEMA_A },
        { id: B, schema: SCHEMA_B },
        { id: C, schema: SCHEMA_A },
      ],
      configured: [A, C],
    });
    const parent = await parentOnA();
    const listed = await rpc(harness, parent.token, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {},
    });
    const tools = (
      listed.json.result as {
        tools?: Array<{ name: string; description?: string }>;
      }
    ).tools;
    const create = tools?.find((tool) => tool.name === "task_create");
    assert.ok(create?.description);
    assert.match(create.description, /agent_list/);
    assert.match(create.description, /agent_get/);
    assert.equal(create.description.includes(A), false);
    assert.equal(create.description.includes(B), false);
    assert.equal(create.description.includes(C), false);
  });
});

describe("task_create on the caller's own agent", () => {
  let harness: Harness;

  afterEach(async () => {
    await harness.close();
  });

  it("keeps the same-agent inheritance and override behaviour", async () => {
    harness = await startHarness({
      agents: [
        { id: A, schema: SCHEMA_A },
        { id: B, schema: SCHEMA_B },
      ],
    });
    const parent = await harness.tasks.createTask(
      harness.agents[A].bridge,
      harness.dir,
      undefined,
      "agent",
    );
    const lease = harness.tasks.authority.leaseFor(parent.taskId);
    assert.ok(lease);
    const token = harness.capabilities.mint(parent.taskId, A, lease.generation);

    // Override the parent's own execution so inheritance has a value to carry.
    const written = await harness.request(
      "PUT",
      `/api/v1/tasks/${parent.taskId}/config/model`,
      { value: "model-a2" },
    );
    assert.equal(written.status, 200);

    const inherited = await callTool(harness, token, "task_create", {
      title: "inherits",
    });
    const inheritedId = createdTaskId(inherited.json);
    assert.equal(harness.store.getBindingAgent(inheritedId), A);
    assert.equal(harness.store.getTask(inheritedId)?.model, "model-a2");

    // The same agent's schema is used for validation, and its own reason text
    // is unchanged.
    const invalid = await callTool(harness, token, "task_create", {
      title: "same-agent invalid",
      thinking: "extreme",
    });
    const error = toolErrorText(invalid.json);
    assert.match(error, /invalid_config_value:thinking/);
    assert.match(error, /Candidates: low, medium, high\./);
  });
});
