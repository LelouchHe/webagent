import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { AgentBridge } from "../src/bridge.ts";
import {
  AgentRegistry,
  StaticAgentEnvironment,
  type RegistryTransport,
} from "../src/agent-registry.ts";
import { DirectoryError, type DirectoryErrorCode } from "../src/api/index.ts";
import { AuthStore } from "../src/auth-store.ts";
import { createLocalTaskOps } from "./fixtures.ts";
import { createCoreServices } from "../src/core-services.ts";
import { handleAgentEvent } from "../src/event-handler.ts";
import { ExecutionAdapter } from "../src/execution-adapter.ts";
import {
  assertAgentCallerGeneration,
  ExecutionAuthority,
} from "../src/execution-authority.ts";
import {
  createDirectoryOps,
  createLocalAgentDirectory,
  createLocalTaskServices,
  DEFAULT_AGENT_PROBE_TIMEOUT_MS,
  HostConnection,
  HostRegistry,
  REMOTE_PROBE_TIMEOUT_MS,
} from "../src/host/index.ts";
import { createRequestHandler } from "../src/http/index.ts";
import { registerMcpTools } from "../src/mcp/index.ts";
import { withRequestErrorBoundary } from "../src/request-boundary.ts";
import type { SyncTimer } from "../src/shared/sync/index.ts";
import { SseManager } from "../src/sse-manager.ts";
import { Store } from "../src/store/index.ts";
import { TaskManager } from "../src/task/index.ts";
import { TaskStateManager } from "../src/task-state.ts";
import type { AgentEvent, ConfigOption } from "../src/types.ts";
import { fakePeer } from "./fixtures/fake-peer.ts";

const SAMPLE_OPTIONS: ConfigOption[] = [
  {
    type: "select",
    id: "model",
    name: "Model",
    category: "model",
    currentValue: "m-1",
    options: [
      { value: "m-1", name: "Model One" },
      { value: "m-2", name: "Model Two" },
    ],
  },
  {
    type: "boolean",
    id: "fast",
    name: "Fast Mode",
    currentValue: true,
  },
];

const EXPECTED_REST_OPTIONS = [
  {
    type: "select",
    id: "model",
    name: "Model",
    options: [
      { value: "m-1", name: "Model One" },
      { value: "m-2", name: "Model Two" },
    ],
  },
  {
    type: "boolean",
    id: "fast",
    name: "Fast Mode",
  },
];

const EXPECTED_PROJECTED_OPTIONS = [
  {
    id: "model",
    name: "Model",
    values: [
      { value: "m-1", name: "Model One" },
      { value: "m-2", name: "Model Two" },
    ],
  },
];

const COLLIDING_MODEL_OPTIONS: ConfigOption[] = [
  {
    type: "select",
    id: "model",
    name: "Model",
    category: "model",
    currentValue: "p/m",
    options: [
      { value: '["p","m"]', name: "Encoded Pair" },
      { value: "p/m", name: "Literal Slash" },
    ],
  },
];

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function assertDirectoryError(
  err: unknown,
  code: DirectoryErrorCode,
  match?: RegExp,
): boolean {
  assert.ok(
    err instanceof DirectoryError,
    `expected DirectoryError, got ${String(err)}`,
  );
  assert.equal(err.code, code);
  if (match) assert.match(err.message, match);
  return true;
}

async function callMcpTool(
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ isError: boolean; text: string; json?: unknown }> {
  const res = await client.callTool({ name, arguments: args });
  const content = res.content as Array<{ type: string; text?: string }>;
  const text = content.find((c) => c.type === "text")?.text ?? "";
  let json: unknown;
  try {
    json = JSON.parse(text) as unknown;
  } catch {
    json = undefined;
  }
  return { isError: Boolean(res.isError), text, json };
}

async function openMcpClient(
  opts: Parameters<typeof registerMcpTools>[3],
  principal?: Parameters<typeof registerMcpTools>[1],
) {
  const server = new McpServer({ name: "test", version: "0.0.0" });
  registerMcpTools(
    server,
    principal ?? {
      caller: {
        kind: "agent",
        taskId: "task-1",
        agentId: "local-agent",
        generation: 1,
      },
      initializing: false,
    },
    undefined,
    opts,
  );
  const client = new Client({ name: "test-client", version: "0.0.0" });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport),
  ]);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

function makeBridge(
  caps: { delete?: object; close?: object } = { delete: {} },
) {
  const events: AgentEvent[] = [];
  const bridge = new AgentBridge(
    "unused",
    { getAgentSessionId: () => undefined, getTaskId: () => undefined },
    "agent-a",
  );
  bridge.on("event", (event: AgentEvent) => events.push(event));
  const b = bridge as any;
  b.sessionCapabilities = caps;
  return { bridge, b, events };
}

describe("bridge internal probe session", () => {
  it("opens home-cwd session without mcpServers, drops notifications, cancels permissions, retires, and clears bookkeeping", async () => {
    const { bridge, b, events } = makeBridge({ delete: {} });
    const calls: Array<{ cwd: string; mcpServers: unknown }> = [];
    const deleted: string[] = [];
    const retireGate = deferred();

    b.connection = fakePeer({
      newSession: async (params) => {
        calls.push({ cwd: params.cwd, mcpServers: params.mcpServers });
        await b.handleSessionUpdate({
          sessionId: "probe-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "dropped-before" },
          },
        });
        const perm = await b.handlePermission({
          sessionId: "probe-1",
          toolCall: { toolCallId: "tc-1", title: "Run tool" },
          options: [],
        });
        assert.equal(perm.outcome.outcome, "cancelled");
        return { sessionId: "probe-1", configOptions: SAMPLE_OPTIONS };
      },
      deleteSession: async (params) => {
        await b.handleSessionUpdate({
          sessionId: params.sessionId,
          update: { sessionUpdate: "config_option_update", configOptions: [] },
        });
        deleted.push(params.sessionId);
        await retireGate.promise;
        return {};
      },
    });

    const probePromise = bridge.probeConfigOptions();
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(deleted, ["probe-1"]);
    retireGate.resolve();

    const options = await probePromise;
    assert.equal(calls.length, 1);
    assert.equal(calls[0].cwd, homedir());
    assert.deepEqual(calls[0].mcpServers, []);
    assert.equal(options.length, 2);
    assert.equal(events.length, 0);
    assert.equal(b.probeSessions.size, 0);
    assert.equal(b.unboundNewSessionIds.size, 0);
    assert.equal(b.pendingSessionUpdates.size, 0);
    assert.equal(b.executionLeases.size, 0);
    assert.equal(b.invalidatedSessionCodecs.size, 0);
  });

  it("retires the probe session and clears tracking when option normalization throws", async () => {
    const { bridge, b } = makeBridge({ delete: {} });
    const deleted: string[] = [];
    b.connection = fakePeer({
      newSession: async () => ({
        sessionId: "probe-bad-norm",
        configOptions: COLLIDING_MODEL_OPTIONS,
      }),
      deleteSession: async (params) => {
        deleted.push(params.sessionId);
        return {};
      },
    });

    await assert.rejects(
      () => bridge.probeConfigOptions(),
      /Canonical model identity collision/,
    );
    assert.deepEqual(deleted, ["probe-bad-norm"]);
    assert.equal(b.probeSessions.size, 0);
    assert.equal(b.pendingSessionUpdates.size, 0);
  });

  it("does not interfere with a concurrent real newSession on the same bridge", async () => {
    const realGate = deferred();
    const probeGate = deferred();
    const events: AgentEvent[] = [];
    let mappedReal = false;

    const bridge = new AgentBridge(
      "unused",
      {
        getAgentSessionId: (taskId) =>
          taskId === "task-real" ? "real-1" : undefined,
        getTaskId: (sessionId) =>
          mappedReal && sessionId === "real-1" ? "task-real" : undefined,
      },
      "agent-a",
    );
    bridge.on("event", (event: AgentEvent) => events.push(event));
    const b = bridge as any;
    b.sessionCapabilities = { close: {} };
    const closed: string[] = [];
    let callCount = 0;

    b.connection = fakePeer({
      newSession: async () => {
        callCount++;
        if (callCount === 1) {
          await realGate.promise;
          return { sessionId: "real-1", configOptions: SAMPLE_OPTIONS };
        }
        await b.handleSessionUpdate({
          sessionId: "probe-2",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "probe-noise" },
          },
        });
        await probeGate.promise;
        return { sessionId: "probe-2", configOptions: SAMPLE_OPTIONS };
      },
      closeSession: async (params) => {
        await b.handleSessionUpdate({
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "probe-retire-noise" },
          },
        });
        closed.push(params.sessionId);
        return {};
      },
    });

    const realPromise = bridge.newSession("/repo");
    const probePromise = bridge.probeConfigOptions();
    await b.handleSessionUpdate({
      sessionId: "real-1",
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "real-hello" },
      },
    });

    probeGate.resolve();
    assert.equal((await probePromise).length, 2);
    assert.deepEqual(closed, ["probe-2"]);
    assert.equal(b.pendingSessionUpdates.has("probe-2"), false);

    realGate.resolve();
    assert.equal((await realPromise).sessionId, "real-1");
    mappedReal = true;
    bridge.sessionMapped("real-1", "task-real");

    assert.equal(events.length, 1);
    assert.equal(events[0].type, "message_chunk");
    assert.equal(events[0].text, "real-hello");
    assert.equal(b.probeSessions.size, 0);
    assert.equal(b.pendingSessionUpdates.size, 0);
  });

  it("retires a late session/new best-effort after abort", async () => {
    const { bridge, b } = makeBridge({ delete: {} });
    const newGate = deferred();
    const deleted: string[] = [];
    b.connection = fakePeer({
      newSession: async () => {
        await newGate.promise;
        return { sessionId: "late-probe", configOptions: SAMPLE_OPTIONS };
      },
      deleteSession: async (params) => {
        deleted.push(params.sessionId);
        return {};
      },
    });

    const ac = new AbortController();
    const p = bridge.probeConfigOptions({ signal: ac.signal });
    ac.abort(new Error("deadline"));
    await assert.rejects(p, /deadline/);

    newGate.resolve();
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(deleted, ["late-probe"]);
    assert.equal(b.probeSessions.size, 0);
  });
});

describe("LocalAgentDirectory core semantics", () => {
  function makeFixture(probeTimeoutMs = 60) {
    let startCount = 0;
    let probeCalls = 0;
    let shutdownCount = 0;
    let probeBehavior: () => Promise<ConfigOption[]> = async () =>
      SAMPLE_OPTIONS;

    const registry = new AgentRegistry({
      agents: {
        "agent-a": { cmd: "unused" },
        "agent-empty": { cmd: "unused" },
      },
      defaultAgentId: "agent-a",
      createTransport: (agentId): RegistryTransport => {
        let live = false;
        return {
          agentId,
          isAvailable: () => live,
          start: async () => {
            startCount++;
            live = true;
          },
          shutdown: async () => {
            shutdownCount++;
            live = false;
          },
          probeConfigOptions: async (opts) => {
            probeCalls++;
            if (agentId === "agent-empty") return [];
            const gate = probeBehavior();
            if (!opts?.signal) return gate;
            return new Promise<ConfigOption[]>((resolvePromise, reject) => {
              const onAbort = () => {
                reject(
                  opts.signal!.reason instanceof Error
                    ? opts.signal!.reason
                    : new Error("aborted"),
                );
              };
              if (opts.signal!.aborted) {
                onAbort();
                return;
              }
              opts.signal!.addEventListener("abort", onAbort, { once: true });
              gate.then(
                (v) => {
                  opts.signal!.removeEventListener("abort", onAbort);
                  resolvePromise(v);
                },
                (e) => {
                  opts.signal!.removeEventListener("abort", onAbort);
                  reject(e instanceof Error ? e : new Error(String(e)));
                },
              );
            });
          },
        };
      },
    });

    const dir = createLocalAgentDirectory({
      agentIds: ["agent-a", "agent-empty"],
      agents: registry,
      probeTimeoutMs,
    });
    return {
      dir,
      registry,
      setProbeBehavior: (fn: () => Promise<ConfigOption[]>) => {
        probeBehavior = fn;
      },
      counts: () => ({ startCount, probeCalls, shutdownCount }),
    };
  }

  it("reads cold directory and agent detail without starting any process", async () => {
    const fx = makeFixture();
    assert.deepEqual(fx.dir.list(), {
      defaultAgentId: "agent-a",
      agents: [
        { id: "agent-a", info: null },
        { id: "agent-empty", info: null },
      ],
    });
    assert.deepEqual(fx.dir.get("agent-a"), {
      id: "agent-a",
      info: null,
      configOptions: null,
    });
    assert.throws(
      () => fx.dir.get("unknown-agent"),
      (err) => assertDirectoryError(err, "agent_not_found"),
    );
    await assert.rejects(
      () => fx.dir.probe("unknown-agent"),
      (err) => assertDirectoryError(err, "agent_not_found"),
    );
    assert.equal(fx.counts().startCount, 0);
  });

  it("coalesces concurrent probes and reuses the cache on subsequent probes", async () => {
    const fx = makeFixture();
    const gate = deferred<ConfigOption[]>();
    fx.setProbeBehavior(() => gate.promise);

    const p1 = fx.dir.probe("agent-a");
    const p2 = fx.dir.probe("agent-a");
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(fx.counts().probeCalls, 1);

    gate.resolve(SAMPLE_OPTIONS);
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.deepEqual(r1.configOptions, EXPECTED_REST_OPTIONS);
    assert.deepEqual(r2.configOptions, EXPECTED_REST_OPTIONS);
    assert.equal(JSON.stringify(r1).includes("currentValue"), false);
    assert.equal("live" in r1, false);

    const r3 = await fx.dir.probe("agent-a");
    assert.deepEqual(r3.configOptions, EXPECTED_REST_OPTIONS);
    assert.equal(fx.counts().probeCalls, 1);
  });

  it("caches empty [] as observed so a second probe does not reopen a session", async () => {
    const fx = makeFixture();
    const first = await fx.dir.probe("agent-empty");
    assert.deepEqual(first.configOptions, []);
    assert.equal(fx.counts().probeCalls, 1);

    const second = await fx.dir.probe("agent-empty");
    assert.deepEqual(second.configOptions, []);
    assert.equal(fx.counts().probeCalls, 1);
  });

  it("does not overwrite options reported by a real session during an in-flight probe", async () => {
    const fx = makeFixture();
    const gate = deferred<ConfigOption[]>();
    fx.setProbeBehavior(() => gate.promise);

    const probeInFlight = fx.dir.probe("agent-a");
    await new Promise((r) => setTimeout(r, 10));
    const adapter = fx.registry.existing("agent-a")!;
    const realOptions: ConfigOption[] = [
      {
        type: "select",
        id: "model",
        name: "Model",
        currentValue: "real-model",
        options: [{ value: "real-model", name: "Real Model" }],
      },
    ];
    adapter.cachedConfigOptions = realOptions;
    gate.resolve(SAMPLE_OPTIONS);

    const result = await probeInFlight;
    assert.deepEqual(result.configOptions, [
      {
        type: "select",
        id: "model",
        name: "Model",
        options: [{ value: "real-model", name: "Real Model" }],
      },
    ]);
    assert.deepEqual(adapter.cachedConfigOptions, realOptions);
  });

  it("times out a hanging probe without restarting the process and allows a later probe", async () => {
    const fx = makeFixture(40);
    const hangGate = deferred<ConfigOption[]>();
    fx.setProbeBehavior(() => hangGate.promise);

    await assert.rejects(
      () => fx.dir.probe("agent-a"),
      (err) => assertDirectoryError(err, "agent_probe_timeout"),
    );
    assert.equal(fx.counts().shutdownCount, 0);
    assert.equal(fx.dir.get("agent-a").configOptions, null);

    fx.setProbeBehavior(async () => SAMPLE_OPTIONS);
    const recovered = await fx.dir.probe("agent-a");
    assert.deepEqual(recovered.configOptions, EXPECTED_REST_OPTIONS);
  });
});

describe("REST /api/v1/agents directory, ops rejection, host-token auth, and real mock-ACP probe", () => {
  interface RestFixture {
    baseUrl: string;
    adminToken: string;
    hostToken: string;
    store: Store;
    broadcasts: AgentEvent[];
    probeCalls: { count: number };
    req: (
      method: string,
      path: string,
      token?: string,
      extraHeaders?: Record<string, string>,
    ) => Promise<{ status: number; body: Record<string, unknown> }>;
    countRows: (table: string) => number;
    close: () => Promise<void>;
  }

  let srv: RestFixture;

  beforeEach(async () => {
    const dir = mkdtempSync(join(tmpdir(), "webagent-dir-rest-"));
    const store = new Store(join(dir, "test.db"));
    const authStore = new AuthStore(join(dir, "tokens.json"));
    await authStore.load();
    const adminTok = await authStore.addToken("admin-1", "admin");
    const hostTok = await authStore.addToken("hub-1", "host");

    const probeCalls = { count: 0 };
    const adapter = new ExecutionAdapter("agent-a");
    let live = false;
    adapter.bindBridge({
      isAvailable: () => live,
      probeConfigOptions: async () => {
        live = true;
        probeCalls.count++;
        return SAMPLE_OPTIONS;
      },
    });
    const env = new StaticAgentEnvironment("agent-a", [adapter], {
      isConfigured: (id) => id === "agent-a",
    });
    const resolveOrig = env.resolve.bind(env);
    env.resolve = async (agentId) => {
      if (agentId === "agent-a") {
        live = true;
        adapter.agentInfo = { name: "Agent A", version: "1.2.3" };
        return adapter;
      }
      return resolveOrig(agentId);
    };

    const tasks = new TaskManager({
      store,
      defaultCwd: dir,
      dataDir: dir,
      state: new TaskStateManager(),
      authority: new ExecutionAuthority(),
      agents: env,
    });
    const localDirectory = createLocalAgentDirectory({
      agentIds: ["agent-a"],
      agents: env,
    });
    const broadcasts: AgentEvent[] = [];
    const sseManager = Object.assign(new SseManager(), {
      broadcast(ev: AgentEvent) {
        broadcasts.push(ev);
      },
    });
    const attachmentSecret = Buffer.alloc(32, 3);
    const taskOps = createLocalTaskOps({
      store,
      tasks,
      attachmentSecret,
      bashOutputLimit: 1024,
      agentIds: ["agent-a"],
      broadcast: (event) => {
        sseManager.broadcast(event);
      },
    });
    const core = createCoreServices({
      ...createLocalTaskServices({
        store,
        tasks,
        taskOps,
        agentDirectory: localDirectory,
        broadcast: (event) => {
          sseManager.broadcast(event);
        },
      }),
      store,
      tasks,
      taskOps,
      sseManager,
      publicDir: join(dir, "public"),
      dataDir: dir,
      limits: { bash_output: 1024, image_upload: 1024 },
      agentDirectory: localDirectory,
      attachmentSecret,
    });
    const handler = createRequestHandler({
      ...core,
      sseManager,
      publicDir: join(dir, "public"),
      dataDir: dir,
      limits: { image_upload: 1024 },
      authStore,
      attachmentSecret: Buffer.alloc(32, 3),
    });
    const server = http.createServer(withRequestErrorBoundary(handler));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const db = (
      store as unknown as {
        db: { prepare: (sql: string) => { get: () => { n: number } } };
      }
    ).db;

    srv = {
      baseUrl,
      adminToken: adminTok.token,
      hostToken: hostTok.token,
      store,
      broadcasts,
      probeCalls,
      req: async (method, path, token, extraHeaders) => {
        const headers: Record<string, string> = { ...extraHeaders };
        if (token) headers.Authorization = `Bearer ${token}`;
        const res = await fetch(`${baseUrl}${path}`, { method, headers });
        return {
          status: res.status,
          body: (await res.json()) as Record<string, unknown>,
        };
      },
      countRows: (table) =>
        db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n,
      close: async () => {
        await new Promise<void>((r) => {
          server.close(() => {
            r();
          });
        });
        store.close();
        rmSync(dir, { recursive: true, force: true });
      },
    };
  });

  afterEach(async () => {
    await srv.close();
  });

  it("enforces host token scope and rejects unauthenticated requests", async () => {
    for (const [m, p] of [
      ["GET", "/api/v1/agents"],
      ["GET", "/api/v1/agents/agent-a"],
      ["POST", "/api/v1/agents/agent-a/probe"],
      ["GET", "/api/v1/hosts"],
      ["POST", "/api/v1/agents/reload"],
    ]) {
      assert.equal((await srv.req(m, p)).status, 401);
    }

    assert.equal(
      (await srv.req("GET", "/api/v1/hosts", srv.hostToken)).status,
      403,
    );
    assert.equal(
      (await srv.req("POST", "/api/v1/agents/reload", srv.hostToken)).status,
      403,
    );
    // Host-scope allowlist rejects ids outside AGENT_ID_PATTERN
    for (const [m, p] of [
      ["GET", "/api/v1/agents/Bad_Agent"],
      ["POST", "/api/v1/agents/Bad_Agent/probe"],
      ["GET", "/api/v1/agents/-leading"],
    ]) {
      assert.equal(
        (await srv.req(m, p, srv.hostToken)).status,
        403,
        `${m} ${p} must be rejected by host-scope allowlist`,
      );
    }

    const coldList = await srv.req("GET", "/api/v1/agents", srv.hostToken);
    assert.equal(coldList.status, 200);
    assert.deepEqual(coldList.body, {
      defaultAgentId: "agent-a",
      agents: [{ id: "agent-a", info: null }],
    });

    const coldGet = await srv.req(
      "GET",
      "/api/v1/agents/agent-a",
      srv.hostToken,
    );
    assert.equal(coldGet.status, 200);
    assert.deepEqual(coldGet.body, {
      id: "agent-a",
      info: null,
      configOptions: null,
    });

    const probed = await srv.req(
      "POST",
      "/api/v1/agents/agent-a/probe",
      srv.hostToken,
    );
    assert.equal(probed.status, 200);
    assert.deepEqual(probed.body, {
      id: "agent-a",
      info: { name: "Agent A", version: "1.2.3" },
      configOptions: EXPECTED_REST_OPTIONS,
    });
    assert.equal(JSON.stringify(probed.body).includes("currentValue"), false);
    assert.equal("live" in probed.body, false);
  });

  it("returns 404 agent_not_found for unconfigured agent on GET and probe", async () => {
    const getRes = await srv.req(
      "GET",
      "/api/v1/agents/no-such-agent",
      srv.hostToken,
    );
    assert.equal(getRes.status, 404);
    assert.equal(getRes.body.code, "agent_not_found");

    const probeRes = await srv.req(
      "POST",
      "/api/v1/agents/no-such-agent/probe",
      srv.hostToken,
    );
    assert.equal(probeRes.status, 404);
    assert.equal(probeRes.body.code, "agent_not_found");
    assert.equal(srv.probeCalls.count, 0);
  });

  it("rejects X-Client-Op-Id on probe with 400 op_id_not_supported without entering ops", async () => {
    const res = await srv.req(
      "POST",
      "/api/v1/agents/agent-a/probe?ignored=1",
      srv.hostToken,
      { "X-Client-Op-Id": "op-123" },
    );
    assert.equal(res.status, 400);
    assert.equal(res.body.code, "op_id_not_supported");
    assert.equal(srv.probeCalls.count, 0);
    assert.equal(srv.countRows("ops"), 0);
  });

  it("returns 400 Invalid URL encoding for malformed percent-encoded agentId on GET and probe", async () => {
    for (const [method, path] of [
      ["GET", "/api/v1/agents/%ZZ"],
      ["POST", "/api/v1/agents/%ZZ/probe"],
    ]) {
      const res = await srv.req(method, path, srv.adminToken);
      assert.equal(res.status, 400, `${method} ${path} should return 400`);
      assert.equal(res.body.error, "Invalid URL encoding");
    }
  });

  it("probes a real mock ACP subprocess with zero Task DB writes and zero Task-scoped broadcasts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "webagent-dir-real-acp-"));
    const store = new Store(join(dir, "test.db"));
    const broadcasts: AgentEvent[] = [];
    const sseManager = Object.assign(new SseManager(), {
      broadcast(ev: AgentEvent) {
        broadcasts.push(ev);
      },
    });
    const mockAgentPath = resolvePath("test/e2e/mock-agent.ts");
    const cmd = `${process.execPath} --experimental-strip-types ${mockAgentPath}`;
    const holder: { tasks?: TaskManager } = {};

    const registry = new AgentRegistry({
      agents: { mock: { cmd } },
      defaultAgentId: "mock",
      createTransport: (agentId) => {
        const bridge = new AgentBridge(
          cmd,
          store.sessionView(agentId),
          agentId,
        );
        bridge.on("event", (event: AgentEvent) => {
          if (!holder.tasks) return;
          handleAgentEvent(
            event,
            holder.tasks,
            store,
            bridge,
            {
              cancelTimeout: 5000,
              recentPathsLimit: 10,
              dataDir: dir,
              imageUploadLimit: 1024,
            },
            sseManager,
          );
        });
        return bridge;
      },
    });
    holder.tasks = new TaskManager({
      store,
      defaultCwd: dir,
      dataDir: dir,
      state: new TaskStateManager(),
      authority: new ExecutionAuthority(),
      agents: registry,
    });
    const localDir = createLocalAgentDirectory({
      agentIds: ["mock"],
      agents: registry,
    });
    const db = (
      store as unknown as {
        db: { prepare: (sql: string) => { get: () => { n: number } } };
      }
    ).db;
    const countRows = (table: string) =>
      db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;

    try {
      const tasksBefore = countRows("tasks");
      const sessionsBefore = countRows("agent_sessions");
      const eventsBefore = countRows("events");

      const probed = await localDir.probe("mock");
      assert.equal(probed.id, "mock");
      assert.ok(probed.configOptions.length > 0);
      assert.equal(JSON.stringify(probed).includes("currentValue"), false);
      assert.equal("live" in probed, false);
      assert.equal(countRows("tasks"), tasksBefore);
      assert.equal(countRows("agent_sessions"), sessionsBefore);
      assert.equal(countRows("events"), eventsBefore);

      const taskScopedTypes = new Set([
        "config_option_update",
        "available_commands_update",
        "permission_request",
        "message_chunk",
        "task_created",
      ]);
      for (const ev of broadcasts) {
        assert.equal(
          taskScopedTypes.has(ev.type),
          false,
          `unexpected task-scoped broadcast during probe: ${ev.type}`,
        );
      }
    } finally {
      await registry.shutdownAll();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("MCP directory tools (local & remote) and authorization", () => {
  interface McpFixture {
    peerUrl: string;
    peerRequests: Array<{
      method: string;
      path: string;
      opHeader: string | undefined;
    }>;
    setPeerMode: (
      mode:
        | "cold"
        | "unavailable"
        | "probe_timeout"
        | "probe_failed"
        | "transport_500"
        | "not_found"
        | "bare_404"
        | "unknown_code_404"
        | "mismatched_status"
        | "mistyped_body"
        | "bad_shape"
        | "wrong_id"
        | "unauthorized"
        | "forbidden",
    ) => void;
    getPeerProbeCount: () => number;
    getLocalProbeCount: () => number;
    setLocalProbeGate: (gate: Promise<ConfigOption[]> | null) => void;
    authority: ExecutionAuthority;
    directoryOps: ReturnType<typeof createDirectoryOps>;
    caller: {
      kind: "agent";
      taskId: string;
      agentId: string;
      generation: number;
    };
    mcp: Awaited<ReturnType<typeof openMcpClient>>;
    close: () => Promise<void>;
  }

  let fx: McpFixture;

  beforeEach(async () => {
    const peerRequests: McpFixture["peerRequests"] = [];
    let peerMode:
      | "cold"
      | "unavailable"
      | "probe_timeout"
      | "probe_failed"
      | "transport_500"
      | "not_found"
      | "bare_404"
      | "unknown_code_404"
      | "mismatched_status"
      | "mistyped_body"
      | "bad_shape"
      | "wrong_id"
      | "unauthorized"
      | "forbidden" = "cold";
    let peerCachedOptions: typeof EXPECTED_REST_OPTIONS | null = null;
    let peerProbeCount = 0;

    const peerModeResponses: Record<
      string,
      { status: number; body: unknown; probeOnly?: true } | undefined
    > = {
      unauthorized: { status: 401, body: { error: "Unauthorized" } },
      forbidden: { status: 403, body: { error: "Forbidden" } },
      unavailable: {
        status: 503,
        body: {
          error: "Agent peer-agent failed to start: ENOENT",
          code: "agent_unavailable",
        },
      },
      probe_timeout: {
        status: 504,
        probeOnly: true,
        body: {
          error: "Timed out probing agent peer-agent after 30000ms",
          code: "agent_probe_timeout",
        },
      },
      probe_failed: {
        status: 502,
        body: {
          error: "Failed to probe agent peer-agent: session/new rejected",
          code: "agent_probe_failed",
        },
      },
      transport_500: { status: 500, body: { error: "Internal Server Error" } },
      not_found: {
        status: 404,
        body: { error: "Not found", code: "agent_not_found" },
      },
      bare_404: { status: 404, body: { error: "Not found" } },
      unknown_code_404: {
        status: 404,
        body: { error: "No route", code: "route_not_found" },
      },
      mismatched_status: {
        status: 500,
        body: {
          error: "Claimed timeout on 500",
          code: "agent_probe_timeout",
        },
      },
      mistyped_body: {
        status: 503,
        body: { error: 123, code: "agent_unavailable" },
      },
      bad_shape: { status: 200, body: { unexpected: true } },
      wrong_id: {
        status: 200,
        body: {
          id: "other-agent",
          info: null,
          configOptions: EXPECTED_REST_OPTIONS,
        },
      },
    };

    const peerServer = http.createServer((req, res) => {
      const url = req.url ?? "/";
      const method = req.method ?? "GET";
      peerRequests.push({
        method,
        path: url,
        opHeader: req.headers["x-client-op-id"] as string | undefined,
      });
      res.setHeader("Content-Type", "application/json");
      const override = peerModeResponses[peerMode];
      if (
        override &&
        (!override.probeOnly ||
          (method === "POST" && url === "/api/v1/agents/peer-agent/probe"))
      ) {
        res.writeHead(override.status);
        res.end(JSON.stringify(override.body));
        return;
      }
      if (method === "GET" && url === "/api/v1/agents") {
        res.writeHead(200);
        res.end(
          JSON.stringify({
            defaultAgentId: "peer-agent",
            agents: [
              {
                id: "peer-agent",
                info: peerCachedOptions
                  ? { name: "Peer CLI", version: "9.0.0" }
                  : null,
              },
            ],
          }),
        );
        return;
      }
      if (method === "GET" && url === "/api/v1/agents/peer-agent") {
        res.writeHead(200);
        res.end(
          JSON.stringify({
            id: "peer-agent",
            info: peerCachedOptions
              ? { name: "Peer CLI", version: "9.0.0" }
              : null,
            configOptions: peerCachedOptions,
          }),
        );
        return;
      }
      if (method === "POST" && url === "/api/v1/agents/peer-agent/probe") {
        peerProbeCount++;
        peerCachedOptions = EXPECTED_REST_OPTIONS;
        res.writeHead(200);
        res.end(
          JSON.stringify({
            id: "peer-agent",
            info: { name: "Peer CLI", version: "9.0.0" },
            configOptions: peerCachedOptions,
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end(JSON.stringify({ error: "Not found" }));
    });
    await new Promise<void>((r) => peerServer.listen(0, "127.0.0.1", r));
    const peerUrl = `http://127.0.0.1:${(peerServer.address() as AddressInfo).port}`;

    let localProbes = 0;
    let localProbeGate: Promise<ConfigOption[]> | null = null;
    const localAdapter = new ExecutionAdapter("local-agent");
    let localLive = false;
    localAdapter.bindBridge({
      isAvailable: () => localLive,
      probeConfigOptions: async () => {
        localProbes++;
        return localProbeGate ?? SAMPLE_OPTIONS;
      },
    });
    const localEnv = new StaticAgentEnvironment("local-agent", [localAdapter], {
      isConfigured: (id) => id === "local-agent",
    });
    localEnv.resolve = async () => {
      localLive = true;
      localAdapter.agentInfo = { name: "Local CLI", version: "1.0.0" };
      return localAdapter;
    };
    const localDir = createLocalAgentDirectory({
      agentIds: ["local-agent"],
      agents: localEnv,
    });
    const hostRegistry = new HostRegistry(
      { mini: { url: peerUrl, token: "host-secret" } },
      { listLinks: () => [] },
    );
    const authority = new ExecutionAuthority();
    const lease = authority.adopt("task-1");
    const caller = {
      kind: "agent" as const,
      taskId: "task-1",
      agentId: "local-agent",
      generation: lease.generation,
    };
    const directoryOps = createDirectoryOps({
      local: localDir,
      remote: hostRegistry,
      authorizeCaller: (c) => {
        assertAgentCallerGeneration(authority, c);
      },
    });
    const mcp = await openMcpClient(
      { directoryTools: directoryOps, configuredHostIds: ["mini"] },
      { caller, initializing: false },
    );

    fx = {
      peerUrl,
      peerRequests,
      setPeerMode: (m) => {
        peerMode = m;
      },
      getPeerProbeCount: () => peerProbeCount,
      getLocalProbeCount: () => localProbes,
      setLocalProbeGate: (g) => {
        localProbeGate = g;
      },
      authority,
      directoryOps,
      caller,
      mcp,
      close: async () => {
        await mcp.close();
        await new Promise<void>((r) => {
          peerServer.close(() => {
            r();
          });
        });
      },
    };
  });

  afterEach(async () => {
    await fx.close();
  });

  it("agent_list is cold-safe and never starts any process", async () => {
    const res = await callMcpTool(fx.mcp.client, "agent_list");
    assert.equal(res.isError, false);
    assert.deepEqual(res.json, {
      host: null,
      default_agent_id: "local-agent",
      agents: [{ agent_id: "local-agent", name: null, version: null }],
    });
    assert.equal(fx.getLocalProbeCount(), 0);
  });

  it("agent_get probes once, projects only select options without current, and reuses cache", async () => {
    const first = await callMcpTool(fx.mcp.client, "agent_get", {
      agent_id: "local-agent",
    });
    assert.equal(first.isError, false);
    assert.deepEqual(first.json, {
      host: null,
      agent_id: "local-agent",
      name: "Local CLI",
      version: "1.0.0",
      options: EXPECTED_PROJECTED_OPTIONS,
    });
    assert.equal(fx.getLocalProbeCount(), 1);

    const second = await callMcpTool(fx.mcp.client, "agent_get", {
      agent_id: "local-agent",
    });
    assert.equal(second.isError, false);
    assert.equal(fx.getLocalProbeCount(), 1);
  });

  it("concurrent agent_get on a cold agent triggers only one probe session", async () => {
    const transportGate = deferred<ConfigOption[]>();
    const transportEntered = deferred();
    const bothEnteredDirectory = deferred();
    let probeEntries = 0;

    const trackedOps: ReturnType<typeof createDirectoryOps> = {
      ...fx.directoryOps,
      probeAgent: (caller, agentId, host) => {
        const result = fx.directoryOps.probeAgent(caller, agentId, host);
        probeEntries++;
        if (probeEntries === 2) bothEnteredDirectory.resolve();
        return result;
      },
    };
    const trackedMcp = await openMcpClient(
      { directoryTools: trackedOps, configuredHostIds: ["mini"] },
      { caller: fx.caller, initializing: false },
    );
    fx.setLocalProbeGate(
      new Promise<ConfigOption[]>((res) => {
        transportEntered.resolve();
        void transportGate.promise.then(res);
      }),
    );

    try {
      const p1 = callMcpTool(trackedMcp.client, "agent_get", {
        agent_id: "local-agent",
      });
      const p2 = callMcpTool(trackedMcp.client, "agent_get", {
        agent_id: "local-agent",
      });
      await Promise.all([
        transportEntered.promise,
        bothEnteredDirectory.promise,
      ]);
      assert.equal(fx.getLocalProbeCount(), 1);

      transportGate.resolve(SAMPLE_OPTIONS);
      const [r1, r2] = await Promise.all([p1, p2]);
      assert.equal(r1.isError, false);
      assert.equal(r2.isError, false);
      assert.deepEqual(r1.json, r2.json);
      assert.equal(fx.getLocalProbeCount(), 1);
    } finally {
      await trackedMcp.close();
    }
  });

  it("host_list returns configured host status without url", async () => {
    const res = await callMcpTool(fx.mcp.client, "host_list");
    assert.equal(res.isError, false);
    const payload = res.json as { hosts: Array<Record<string, unknown>> };
    assert.equal(payload.hosts.length, 1);
    assert.equal(payload.hosts[0].name, "mini");
    assert.equal(payload.hosts[0].state, "connecting");
    assert.equal("url" in payload.hosts[0], false);
  });

  it("remote agent_get probes cold peer without opId and reuses peer cache", async () => {
    const first = await callMcpTool(fx.mcp.client, "agent_get", {
      agent_id: "peer-agent",
      host: "mini",
    });
    assert.equal(first.isError, false);
    assert.deepEqual(first.json, {
      host: "mini",
      agent_id: "peer-agent",
      name: "Peer CLI",
      version: "9.0.0",
      options: EXPECTED_PROJECTED_OPTIONS,
    });
    assert.equal(fx.getPeerProbeCount(), 1);
    assert.equal(
      fx.peerRequests.every((r) => r.opHeader === undefined),
      true,
    );

    const second = await callMcpTool(fx.mcp.client, "agent_get", {
      agent_id: "peer-agent",
      host: "mini",
    });
    assert.equal(second.isError, false);
    assert.equal(fx.getPeerProbeCount(), 1);
  });

  it("validates owner error envelopes and statuses through HostConnection, rejects bare/mismatched errors as host_error, and prefixes MCP error text with code", async () => {
    const conn = new HostConnection({ url: fx.peerUrl, token: "host-secret" });

    // 1. All four valid owner responses (matching code + status + string error) pass through
    const ownerCases: Array<{
      mode: "not_found" | "unavailable" | "probe_timeout" | "probe_failed";
      code: DirectoryErrorCode;
      match: RegExp;
    }> = [
      { mode: "not_found", code: "agent_not_found", match: /Host mini:/ },
      {
        mode: "unavailable",
        code: "agent_unavailable",
        match: /Host mini:.*Agent peer-agent failed to start: ENOENT/,
      },
      {
        mode: "probe_timeout",
        code: "agent_probe_timeout",
        match: /Host mini:.*Timed out probing agent peer-agent/,
      },
      {
        mode: "probe_failed",
        code: "agent_probe_failed",
        match: /Host mini:.*session\/new rejected/,
      },
    ];
    for (const c of ownerCases) {
      fx.setPeerMode(c.mode);
      const before = fx.peerRequests.length;
      await assert.rejects(
        () => conn.probeAgent("mini", "peer-agent"),
        (err) => assertDirectoryError(err, c.code, c.match),
      );
      assert.equal(
        fx.peerRequests.length - before,
        1,
        `remote ${c.code} must not retry`,
      );
    }

    // 2. MCP tool outputs prefix every DirectoryError message with `${code}: `
    // Probe-path timeout through MCP: GET returns cold detail (configOptions: null), then POST /probe returns 504
    fx.setPeerMode("probe_timeout");
    const beforeMcpTimeout = fx.peerRequests.length;
    const mcpTimeout = await callMcpTool(fx.mcp.client, "agent_get", {
      agent_id: "peer-agent",
      host: "mini",
    });
    assert.deepEqual(
      fx.peerRequests
        .slice(beforeMcpTimeout)
        .map(({ method, path }) => ({ method, path })),
      [
        { method: "GET", path: "/api/v1/agents/peer-agent" },
        { method: "POST", path: "/api/v1/agents/peer-agent/probe" },
      ],
    );
    assert.equal(mcpTimeout.isError, true);
    assert.match(mcpTimeout.text, /^agent_probe_timeout: Host mini:/);

    const mcpNoHost = await callMcpTool(fx.mcp.client, "agent_list", {
      host: "ghost-host",
    });
    assert.equal(mcpNoHost.isError, true);
    assert.match(mcpNoHost.text, /^host_not_configured: Host ghost-host /);

    const mcpLocalNotFound = await callMcpTool(fx.mcp.client, "agent_get", {
      agent_id: "no-such-local",
    });
    assert.equal(mcpLocalNotFound.isError, true);
    assert.match(
      mcpLocalNotFound.text,
      /^agent_not_found: Agent no-such-local /,
    );

    // 3. Both 401 and 403 keep precedence as host_unauthorized (HostConnection + MCP text)
    for (const mode of ["unauthorized", "forbidden"] as const) {
      fx.setPeerMode(mode);
      await assert.rejects(
        () => conn.listAgents("mini"),
        (err) => assertDirectoryError(err, "host_unauthorized"),
      );
      const mcpAuthErr = await callMcpTool(fx.mcp.client, "agent_list", {
        host: "mini",
      });
      assert.equal(mcpAuthErr.isError, true);
      assert.match(mcpAuthErr.text, /^host_unauthorized: Host mini /);
    }

    // 4. Bare 404, unknown-code 404, mismatched status, mistyped body, and unknown 500 -> host_error
    for (const mode of [
      "bare_404",
      "unknown_code_404",
      "mismatched_status",
      "mistyped_body",
      "transport_500",
    ] as const) {
      fx.setPeerMode(mode);
      const before = fx.peerRequests.length;
      await assert.rejects(
        () => conn.probeAgent("mini", "peer-agent"),
        (err) => assertDirectoryError(err, "host_error"),
      );
      assert.equal(
        fx.peerRequests.length - before,
        1,
        `remote ${mode} must not retry`,
      );
    }

    // 5. Invalid 200 shape and mismatched agent id -> host_error
    fx.setPeerMode("bad_shape");
    await assert.rejects(
      () => conn.getAgent("mini", "peer-agent"),
      (err) => assertDirectoryError(err, "host_error", /invalid_response/),
    );

    fx.setPeerMode("wrong_id");
    await assert.rejects(
      () => conn.getAgent("mini", "peer-agent"),
      (err) => assertDirectoryError(err, "host_error", /invalid_response/),
    );
  });

  it("times out a hung remote probe within caller budget without retrying", async () => {
    let attempts = 0;
    const timers: Array<{ cb: () => void; ms: number }> = [];
    const fakeTimer: SyncTimer = {
      setTimeout: (cb, ms) => {
        const entry = { cb, ms };
        timers.push(entry);
        return entry;
      },
      clearTimeout: () => {},
    };
    const conn = new HostConnection(
      { url: "http://127.0.0.1:1", token: "t" },
      {
        probeTimeoutMs: 500,
        timer: fakeTimer,
        requestTransport: {
          send: (_opId, _req, signal) => {
            attempts++;
            return new Promise((_resolve, reject) => {
              signal.addEventListener(
                "abort",
                () => {
                  reject(new Error("request aborted"));
                },
                { once: true },
              );
            });
          },
        },
      },
    );

    const pending = conn.probeAgent("mini", "peer-agent");
    assert.equal(attempts, 1);
    assert.equal(timers.length, 1);
    assert.equal(timers[0].ms, 500);
    timers[0].cb();

    await assert.rejects(
      () => pending,
      (err) => assertDirectoryError(err, "host_error"),
    );
    assert.equal(attempts, 1, "timed-out remote probe must not retry");
    assert.ok(
      Number(REMOTE_PROBE_TIMEOUT_MS) > Number(DEFAULT_AGENT_PROBE_TIMEOUT_MS),
      `remote probe timeout (${REMOTE_PROBE_TIMEOUT_MS}ms) must exceed owner deadline (${DEFAULT_AGENT_PROBE_TIMEOUT_MS}ms)`,
    );
  });

  it("enforces generation authority and initializing handshake window on all directory tools and probe path", async () => {
    const toolCalls: Array<{ name: string; args: Record<string, unknown> }> = [
      { name: "agent_list", args: {} },
      { name: "agent_get", args: { agent_id: "local-agent" } },
      { name: "host_list", args: {} },
    ];

    // 1. Initializing window rejects all three tools
    const initMcp = await openMcpClient(
      { directoryTools: fx.directoryOps, configuredHostIds: ["mini"] },
      {
        caller: {
          kind: "agent",
          taskId: "task-1",
          agentId: "local-agent",
          generation: null,
        },
        initializing: true,
      },
    );
    try {
      for (const tc of toolCalls) {
        const res = await callMcpTool(initMcp.client, tc.name, tc.args);
        assert.equal(
          res.isError,
          true,
          `${tc.name} must fail while initializing`,
        );
        assert.match(res.text, /initializing/);
      }
    } finally {
      await initMcp.close();
    }

    // 2. Stale lease between GET and probe rejects inside probeAgent without probing
    const midRevokeOps: ReturnType<typeof createDirectoryOps> = {
      ...fx.directoryOps,
      getAgent: async (caller, agentId, host) => {
        const detail = await fx.directoryOps.getAgent(caller, agentId, host);
        fx.authority.clear("task-1");
        return detail;
      },
    };
    const midRevokeMcp = await openMcpClient(
      { directoryTools: midRevokeOps, configuredHostIds: ["mini"] },
      { caller: fx.caller, initializing: false },
    );
    try {
      const res = await callMcpTool(midRevokeMcp.client, "agent_get", {
        agent_id: "local-agent",
      });
      assert.equal(res.isError, true);
      assert.match(res.text, /execution_replaced/);
      assert.equal(fx.getLocalProbeCount(), 0);
    } finally {
      await midRevokeMcp.close();
    }

    // 3. Warm local-agent so step 4 exercises getAgent's own authority check without hitting probeAgent
    const warmLease = fx.authority.adopt("task-1");
    const warmMcp = await openMcpClient(
      { directoryTools: fx.directoryOps, configuredHostIds: ["mini"] },
      {
        caller: { ...fx.caller, generation: warmLease.generation },
        initializing: false,
      },
    );
    try {
      const warmed = await callMcpTool(warmMcp.client, "agent_get", {
        agent_id: "local-agent",
      });
      assert.equal(warmed.isError, false);
    } finally {
      await warmMcp.close();
    }

    // 4. Stale lease rejects all three tools past the initializing guard (getAgent cache-hit path)
    fx.authority.clear("task-1");
    for (const tc of toolCalls) {
      const res = await callMcpTool(fx.mcp.client, tc.name, tc.args);
      assert.equal(
        res.isError,
        true,
        `${tc.name} must reject stale generation`,
      );
      assert.match(res.text, /execution_replaced/);
    }
  });
});
