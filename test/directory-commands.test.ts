import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DirectoryError, type AgentCaller } from "../src/api/index.ts";
import { createDirectoryOps } from "../src/commands/index.ts";
import { ExecutionAuthority } from "../src/execution-authority.ts";
import {
  createDirectoryHost,
  createLocalAgentDirectory,
  type DirectoryHost,
  type RemoteDirectoryRegistry,
} from "../src/host/index.ts";

describe("DirectoryOps two-layer commands and DirectoryHost authorization", () => {
  it("delegates each DirectoryOps command to exactly one routed DirectoryHost call", async () => {
    const calls: Array<{ method: string; args: unknown[] }> = [];
    const host: DirectoryHost = {
      async listAgents(principal, targetHost) {
        calls.push({ method: "listAgents", args: [principal, targetHost] });
        return { defaultAgentId: "copilot", agents: [] };
      },
      async getAgent(principal, agentId, targetHost) {
        calls.push({
          method: "getAgent",
          args: [principal, agentId, targetHost],
        });
        return { id: agentId, info: null, configOptions: null };
      },
      async probeAgent(principal, agentId, targetHost) {
        calls.push({
          method: "probeAgent",
          args: [principal, agentId, targetHost],
        });
        return { id: agentId, info: null, configOptions: [] };
      },
      async listHosts(principal) {
        calls.push({ method: "listHosts", args: [principal] });
        return [];
      },
    };
    const caller: AgentCaller = {
      kind: "agent",
      taskId: "t-1",
      agentId: "copilot",
      generation: 1,
    };
    const ops = createDirectoryOps(host);

    await ops.listAgents(caller, "mini");
    await ops.getAgent(caller, "copilot", "mini");
    await ops.probeAgent(caller, "copilot");
    await ops.listHosts(caller);

    assert.deepEqual(calls, [
      { method: "listAgents", args: [caller, "mini"] },
      { method: "getAgent", args: [caller, "copilot", "mini"] },
      { method: "probeAgent", args: [caller, "copilot", undefined] },
      { method: "listHosts", args: [caller] },
    ]);
  });

  it("refuses stale, unknown, and null agent generations across all directory commands without touching local or remote backends", async () => {
    const authority = new ExecutionAuthority();
    const initialLease = authority.adopt("task-1");
    let backendCalls = 0;

    const localDir = createLocalAgentDirectory({ agentIds: ["copilot"] });
    const trackedLocal = {
      list() {
        backendCalls++;
        return localDir.list();
      },
      get(agentId: string) {
        backendCalls++;
        return localDir.get(agentId);
      },
      probe(agentId: string) {
        backendCalls++;
        return localDir.probe(agentId);
      },
    };
    const trackedRemote: RemoteDirectoryRegistry = {
      listHostStatus() {
        backendCalls++;
        return [
          {
            name: "mini",
            url: "http://127.0.0.1:6800",
            state: "connected",
            since: "2026-01-01T00:00:00.000Z",
          },
        ];
      },
      async listAgents() {
        backendCalls++;
        return { defaultAgentId: "peer", agents: [] };
      },
      async getAgent(_host, agentId) {
        backendCalls++;
        return { id: agentId, info: null, configOptions: null };
      },
      async probeAgent(_host, agentId) {
        backendCalls++;
        return { id: agentId, info: null, configOptions: [] };
      },
    };

    const ops = createDirectoryOps(
      createDirectoryHost({
        local: trackedLocal,
        remote: trackedRemote,
        authority,
      }),
    );

    const validCaller: AgentCaller = {
      kind: "agent",
      taskId: "task-1",
      agentId: "copilot",
      generation: initialLease.generation,
    };

    // Sanity check: current generation succeeds
    assert.equal((await ops.listAgents(validCaller)).agents.length, 1);
    assert.equal((await ops.listHosts(validCaller)).length, 1);
    const baselineBackendCalls = backendCalls;

    // Advance generation via a committed binding rotation -> old lease becomes stale
    authority.applyBindingChanges([
      {
        taskId: "task-1",
        before: { agentId: "copilot", sessionId: "s-1" },
        after: { agentId: "copilot", sessionId: "s-2" },
      },
    ]);

    const unauthorizedCallers: Array<{ label: string; caller: AgentCaller }> = [
      { label: "stale generation", caller: validCaller },
      {
        label: "unknown generation",
        caller: { ...validCaller, generation: 999 },
      },
      {
        label: "unknown task",
        caller: { ...validCaller, taskId: "unknown-task", generation: 1 },
      },
      {
        label: "null generation",
        caller: { ...validCaller, generation: null },
      },
    ];

    for (const { label, caller } of unauthorizedCallers) {
      await assert.rejects(
        () => ops.listAgents(caller),
        { message: "execution_replaced" },
        `listAgents (local) must refuse ${label}`,
      );
      await assert.rejects(
        () => ops.listAgents(caller, "mini"),
        { message: "execution_replaced" },
        `listAgents (remote) must refuse ${label}`,
      );
      await assert.rejects(
        () => ops.getAgent(caller, "copilot"),
        { message: "execution_replaced" },
        `getAgent (local) must refuse ${label}`,
      );
      await assert.rejects(
        () => ops.getAgent(caller, "peer", "mini"),
        { message: "execution_replaced" },
        `getAgent (remote) must refuse ${label}`,
      );
      await assert.rejects(
        () => ops.probeAgent(caller, "copilot"),
        { message: "execution_replaced" },
        `probeAgent (local) must refuse ${label}`,
      );
      await assert.rejects(
        () => ops.probeAgent(caller, "peer", "mini"),
        { message: "execution_replaced" },
        `probeAgent (remote) must refuse ${label}`,
      );
      await assert.rejects(
        () => ops.listHosts(caller),
        { message: "execution_replaced" },
        `listHosts must refuse ${label}`,
      );
    }

    assert.equal(
      backendCalls,
      baselineBackendCalls,
      "rejected directory calls must never reach local or remote directory backends",
    );
  });

  it("throws DirectoryError(host_not_configured) when a remote host is named without remote registry", async () => {
    const authority = new ExecutionAuthority();
    const lease = authority.adopt("task-1");
    const caller: AgentCaller = {
      kind: "agent",
      taskId: "task-1",
      agentId: "copilot",
      generation: lease.generation,
    };
    const ops = createDirectoryOps(
      createDirectoryHost({
        local: createLocalAgentDirectory({ agentIds: ["copilot"] }),
        authority,
      }),
    );

    for (const run of [
      () => ops.listAgents(caller, "ghost"),
      () => ops.getAgent(caller, "peer", "ghost"),
      () => ops.probeAgent(caller, "peer", "ghost"),
    ]) {
      await assert.rejects(run, (err: unknown) => {
        assert.ok(err instanceof DirectoryError);
        assert.equal(err.code, "host_not_configured");
        assert.match(err.message, /Host ghost is not configured/);
        return true;
      });
    }
    assert.deepEqual(await ops.listHosts(caller), []);
  });
});
