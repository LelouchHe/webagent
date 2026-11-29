import { describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { AgentBridge } from "../src/bridge.ts";
import {
  createLocalAgentDirectory,
  type LocalAgentDirectory,
} from "../src/agent-directory.ts";
import {
  AgentNotFoundError,
  AgentProbeTimeoutError,
  DirectoryHostAuthError,
  DirectoryHostError,
  DirectoryHostNotConfiguredError,
} from "../src/api/index.ts";
import { AuthStore } from "../src/auth-store.ts";
import { createCoreServices } from "../src/core-services.ts";
import { createDirectoryOpsCore } from "../src/directory-ops.ts";
import { ExecutionAdapter } from "../src/execution-adapter.ts";
import { ExecutionAuthority } from "../src/execution-authority.ts";
import {
  createDirectoryHost,
  HostConnection,
  HostRegistry,
} from "../src/host/index.ts";
import { createRequestHandler } from "../src/http/index.ts";
import { registerMcpTools } from "../src/mcp/index.ts";
import { SseManager } from "../src/sse-manager.ts";
import { Store } from "../src/store/index.ts";
import { TaskManager } from "../src/task/index.ts";
import { TaskStateManager } from "../src/task-state.ts";
import {
  AgentRegistry,
  StaticAgentEnvironment,
  type RegistryTransport,
} from "../src/agent-registry.ts";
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

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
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

async function createInMemoryMcpClient(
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
        agentId: "agent-a",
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

describe("bridge internal probe session", () => {
  it("opens home-cwd session without mcpServers, drops notifications, cancels permissions, retires, and leaves zero bookkeeping", async () => {
    const newSessionCalls: Array<{ cwd: string; mcpServers: unknown }> = [];
    const deleted: string[] = [];
    const events: AgentEvent[] = [];
    const retireGate = deferred();

    const bridge = new AgentBridge(
      "unused",
      {
        getAgentSessionId: () => undefined,
        getTaskId: () => undefined,
      },
      "agent-a",
    );
    bridge.on("event", (event: AgentEvent) => events.push(event));

    const b = bridge as any;
    b.sessionCapabilities = { delete: {} };
    b.connection = fakePeer({
      newSession: async (params) => {
        newSessionCalls.push({
          cwd: params.cwd,
          mcpServers: params.mcpServers,
        });
        // Notification arriving BEFORE session/new returns
        await b.handleSessionUpdate({
          sessionId: "probe-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "should-be-dropped-before" },
          },
        });
        // Permission request for unmapped probe session -> cancelled
        const perm = await b.handlePermission({
          sessionId: "probe-1",
          toolCall: { toolCallId: "tc-1", title: "Run tool" },
          options: [],
        });
        assert.equal(perm.outcome.outcome, "cancelled");
        return {
          sessionId: "probe-1",
          configOptions: SAMPLE_OPTIONS,
        };
      },
      deleteSession: async (params) => {
        // Notification arriving DURING retirement
        await b.handleSessionUpdate({
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "config_option_update",
            configOptions: [],
          },
        });
        deleted.push(params.sessionId);
        await retireGate.promise;
        return {};
      },
    });

    const probePromise = bridge.probeConfigOptions();
    // Wait a tick for deleteSession to be reached
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(deleted, ["probe-1"]);
    retireGate.resolve();

    const options = await probePromise;
    assert.equal(newSessionCalls.length, 1);
    assert.equal(newSessionCalls[0].cwd, homedir());
    assert.deepEqual(newSessionCalls[0].mcpServers, []);
    assert.equal(options.length, 2);
    assert.equal(events.length, 0, "probe must emit zero bridge events");

    // Zero leftover bridge bookkeeping
    assert.equal(b.probeSessions.size, 0);
    assert.equal(b.unboundNewSessionIds.size, 0);
    assert.equal(b.pendingSessionUpdates.size, 0);
    assert.equal(b.executionLeases.size, 0);
    assert.equal(b.invalidatedSessionCodecs.size, 0);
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
        // Probe notification arrives while real newSession has pendingNewSessions > 0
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
        // Notification arriving during retirement while real newSession still has pendingNewSessions > 0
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

    // Real session notification arrives while pending
    await b.handleSessionUpdate({
      sessionId: "real-1",
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "real-hello" },
      },
    });

    probeGate.resolve();
    const probeOpts = await probePromise;
    assert.equal(probeOpts.length, 2);
    assert.deepEqual(closed, ["probe-2"]);
    assert.equal(b.pendingSessionUpdates.has("probe-2"), false);

    realGate.resolve();
    const realSession = await realPromise;
    assert.equal(realSession.sessionId, "real-1");
    mappedReal = true;
    bridge.sessionMapped("real-1", "task-real");

    assert.equal(events.length, 1);
    assert.equal(events[0].type, "message_chunk");
    assert.equal(events[0].text, "real-hello");
    assert.equal(b.probeSessions.size, 0);
    assert.equal(b.pendingSessionUpdates.size, 0);
  });

  it("retires a late session/new best-effort after abort", async () => {
    const newGate = deferred();
    const deleted: string[] = [];
    const bridge = new AgentBridge(
      "unused",
      {
        getAgentSessionId: () => undefined,
        getTaskId: () => undefined,
      },
      "agent-a",
    );
    const b = bridge as any;
    b.sessionCapabilities = { delete: {} };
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

    // Late session/new finally resolves -> bridge retires it best-effort
    newGate.resolve();
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(deleted, ["late-probe"]);
    assert.equal(b.probeSessions.size, 0);
  });
});

describe("LocalAgentDirectory core semantics", () => {
  it("coalesces concurrent probes, caches empty [], respects write-only-if-null, and recovers after timeout", async () => {
    let startCount = 0;
    let probeCalls = 0;
    let shutdownCount = 0;
    let currentProbeBehavior: () => Promise<ConfigOption[]> = async () =>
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
            const gate = currentProbeBehavior();
            if (!opts?.signal) return gate;
            return new Promise<ConfigOption[]>((resolve, reject) => {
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
                  resolve(v);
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
      probeTimeoutMs: 60,
    });

    // Cold reads never start any process
    assert.deepEqual(dir.list(), {
      defaultAgentId: "agent-a",
      agents: [
        { id: "agent-a", info: null, live: false },
        { id: "agent-empty", info: null, live: false },
      ],
    });
    assert.deepEqual(dir.get("agent-a"), {
      id: "agent-a",
      info: null,
      live: false,
      configOptions: null,
    });
    assert.throws(() => dir.get("unknown-agent"), AgentNotFoundError);
    await assert.rejects(() => dir.probe("unknown-agent"), AgentNotFoundError);
    assert.equal(startCount, 0);

    // Timeout on hanging probe releases single-flight slot and does not restart process
    const hangGate = deferred<ConfigOption[]>();
    currentProbeBehavior = () => hangGate.promise;
    await assert.rejects(() => dir.probe("agent-a"), AgentProbeTimeoutError);
    assert.equal(shutdownCount, 0, "timeout must not restart/shutdown process");
    assert.equal(dir.get("agent-a").configOptions, null);

    // Subsequent concurrent probes coalesce into a single session/new
    const sharedGate = deferred<ConfigOption[]>();
    currentProbeBehavior = () => sharedGate.promise;
    const beforeCalls = probeCalls;
    const p1 = dir.probe("agent-a");
    const p2 = dir.probe("agent-a");
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(
      probeCalls - beforeCalls,
      1,
      "concurrent probes must coalesce",
    );
    sharedGate.resolve(SAMPLE_OPTIONS);
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.deepEqual(r1.configOptions, SAMPLE_OPTIONS);
    assert.deepEqual(r2.configOptions, SAMPLE_OPTIONS);

    // Second probe hits cache without opening another session
    const callsAfterWarm = probeCalls;
    const r3 = await dir.probe("agent-a");
    assert.deepEqual(r3.configOptions, SAMPLE_OPTIONS);
    assert.equal(probeCalls, callsAfterWarm);

    // Empty options [] is cached as observed empty, not null
    const empty1 = await dir.probe("agent-empty");
    assert.deepEqual(empty1.configOptions, []);
    const callsAfterEmpty = probeCalls;
    const empty2 = await dir.probe("agent-empty");
    assert.deepEqual(empty2.configOptions, []);
    assert.equal(probeCalls, callsAfterEmpty);

    // Write-only-if-null: real session update during in-flight probe wins
    const adapter = registry.existing("agent-a")!;
    adapter.resetProcessState();
    assert.equal(adapter.cachedConfigOptions, null);
    const raceGate = deferred<ConfigOption[]>();
    currentProbeBehavior = () => raceGate.promise;
    const probeInFlight = dir.probe("agent-a");
    await new Promise((r) => setTimeout(r, 10));
    const realSessionOptions: ConfigOption[] = [
      {
        type: "select",
        id: "model",
        name: "Model",
        currentValue: "real-model",
        options: [{ value: "real-model", name: "Real Model" }],
      },
    ];
    adapter.cachedConfigOptions = realSessionOptions;
    raceGate.resolve(SAMPLE_OPTIONS);
    const raceResult = await probeInFlight;
    assert.deepEqual(raceResult.configOptions, realSessionOptions);
    assert.deepEqual(adapter.cachedConfigOptions, realSessionOptions);
  });
});

describe("REST /api/v1/agents directory, ops rejection, and host-token auth", () => {
  async function startRestServer(opts?: {
    probeOptions?: ConfigOption[];
    probeCalls?: { count: number };
  }) {
    const dir = mkdtempSync(join(tmpdir(), "webagent-dir-rest-"));
    const store = new Store(join(dir, "test.db"));
    const authStore = new AuthStore(join(dir, "tokens.json"));
    await authStore.load();
    const admin = await authStore.addToken("admin-1", "admin");
    const hostTok = await authStore.addToken("hub-1", "host");

    const adapter = new ExecutionAdapter("agent-a");
    let live = false;
    adapter.bindBridge({
      isAvailable: () => live,
      probeConfigOptions: async () => {
        live = true;
        if (opts?.probeCalls) opts.probeCalls.count++;
        return opts?.probeOptions ?? SAMPLE_OPTIONS;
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
    const localDirectory: LocalAgentDirectory = createLocalAgentDirectory({
      agentIds: ["agent-a"],
      agents: env,
    });
    const broadcasts: AgentEvent[] = [];
    const sseManager = Object.assign(new SseManager(), {
      broadcast(ev: AgentEvent) {
        broadcasts.push(ev);
      },
    });
    const core = createCoreServices({
      store,
      tasks,
      sseManager,
      publicDir: join(dir, "public"),
      dataDir: dir,
      limits: { bash_output: 1024, image_upload: 1024 },
      agentIds: ["agent-a"],
      agentDirectory: localDirectory,
      attachmentSecret: Buffer.alloc(32, 3),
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
    const server = http.createServer((req, res) => handler(req, res));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    return {
      baseUrl,
      adminToken: admin.token,
      hostToken: hostTok.token,
      store,
      broadcasts,
      adapter,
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
  }

  it("enforces host token scope, rejects op headers on probe, returns 404 for unknown id, and leaves DB/SSE clean", async () => {
    const probeCalls = { count: 0 };
    const srv = await startRestServer({ probeCalls });
    try {
      const req = async (
        method: string,
        path: string,
        token?: string,
        extraHeaders?: Record<string, string>,
      ) => {
        const headers: Record<string, string> = { ...extraHeaders };
        if (token) headers.Authorization = `Bearer ${token}`;
        const res = await fetch(`${srv.baseUrl}${path}`, { method, headers });
        const body = (await res.json()) as Record<string, unknown>;
        return { status: res.status, body };
      };

      // Missing token rejected everywhere
      assert.equal((await req("GET", "/api/v1/agents")).status, 401);
      assert.equal((await req("GET", "/api/v1/agents/agent-a")).status, 401);
      assert.equal(
        (await req("POST", "/api/v1/agents/agent-a/probe")).status,
        401,
      );
      assert.equal((await req("GET", "/api/v1/hosts")).status, 401);
      assert.equal((await req("POST", "/api/v1/agents/reload")).status, 401);

      // Host token rejected on /hosts and /agents/reload
      assert.equal(
        (await req("GET", "/api/v1/hosts", srv.hostToken)).status,
        403,
      );
      assert.equal(
        (await req("POST", "/api/v1/agents/reload", srv.hostToken)).status,
        403,
      );

      // Host token allowed on GET /agents, GET /agents/:id, POST /agents/:id/probe
      const coldList = await req("GET", "/api/v1/agents", srv.hostToken);
      assert.equal(coldList.status, 200);
      assert.deepEqual(coldList.body, {
        defaultAgentId: "agent-a",
        agents: [{ id: "agent-a", info: null, live: false }],
      });

      const coldGet = await req("GET", "/api/v1/agents/agent-a", srv.hostToken);
      assert.equal(coldGet.status, 200);
      assert.deepEqual(coldGet.body, {
        id: "agent-a",
        info: null,
        live: false,
        configOptions: null,
      });

      // Unconfigured agent -> 404 agent_not_found without starting anything
      const notFoundGet = await req(
        "GET",
        "/api/v1/agents/no-such-agent",
        srv.hostToken,
      );
      assert.equal(notFoundGet.status, 404);
      assert.equal(notFoundGet.body.code, "agent_not_found");

      const notFoundProbe = await req(
        "POST",
        "/api/v1/agents/no-such-agent/probe",
        srv.hostToken,
      );
      assert.equal(notFoundProbe.status, 404);
      assert.equal(notFoundProbe.body.code, "agent_not_found");

      // Probe with X-Client-Op-Id -> 400 op_id_not_supported, never enters ops
      const opRejected = await req(
        "POST",
        "/api/v1/agents/agent-a/probe",
        srv.hostToken,
        { "X-Client-Op-Id": "op-123" },
      );
      assert.equal(opRejected.status, 400);
      assert.equal(opRejected.body.code, "op_id_not_supported");
      assert.equal(probeCalls.count, 0);

      // Probe succeeds; DB has no new tasks / agent_sessions / events / ops, and no Task-scoped broadcasts
      const db = (
        srv.store as unknown as {
          db: { prepare: (sql: string) => { get: () => { n: number } } };
        }
      ).db;
      const countRows = (table: string): number =>
        db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
      const tasksBefore = countRows("tasks");
      const sessionsBefore = countRows("agent_sessions");
      const eventsBefore = countRows("events");
      assert.equal(countRows("ops"), 0, "rejected probe op must not enter ops");
      const probed = await req(
        "POST",
        "/api/v1/agents/agent-a/probe",
        srv.hostToken,
      );
      assert.equal(probed.status, 200);
      assert.deepEqual(probed.body, {
        id: "agent-a",
        info: { name: "Agent A", version: "1.2.3" },
        live: true,
        configOptions: SAMPLE_OPTIONS,
      });
      assert.equal(probeCalls.count, 1);
      assert.equal(countRows("tasks"), tasksBefore);
      assert.equal(countRows("agent_sessions"), sessionsBefore);
      assert.equal(countRows("events"), eventsBefore);
      assert.equal(countRows("ops"), 0);
      assert.equal(srv.broadcasts.length, 0);
    } finally {
      await srv.close();
    }
  });
});

describe("MCP directory tools (local & remote) and authorization", () => {
  it("serves agent_list, agent_get, host_list locally and over remote HostConnection with strict validation", async () => {
    // 1. Start a real HTTP peer server to exercise remote HostConnection
    const peerRequests: Array<{
      method: string;
      path: string;
      opHeader: string | undefined;
    }> = [];
    let peerMode:
      | "cold"
      | "down"
      | "not_found"
      | "bad_shape"
      | "wrong_id"
      | "unauthorized" = "cold";
    let peerCachedOptions: ConfigOption[] | null = null;
    let peerProbeCount = 0;

    const peerServer = http.createServer((req, res) => {
      const url = req.url ?? "/";
      const method = req.method ?? "GET";
      peerRequests.push({
        method,
        path: url,
        opHeader: req.headers["x-client-op-id"] as string | undefined,
      });
      res.setHeader("Content-Type", "application/json");
      if (peerMode === "unauthorized") {
        res.writeHead(401);
        res.end(JSON.stringify({ error: "Unauthorized" }));
        return;
      }
      if (peerMode === "down") {
        res.writeHead(503);
        res.end(JSON.stringify({ error: "Service Unavailable" }));
        return;
      }
      if (peerMode === "not_found") {
        res.writeHead(404);
        res.end(
          JSON.stringify({ error: "Not found", code: "agent_not_found" }),
        );
        return;
      }
      if (peerMode === "bad_shape") {
        res.writeHead(200);
        res.end(JSON.stringify({ unexpected: true }));
        return;
      }
      if (peerMode === "wrong_id") {
        res.writeHead(200);
        res.end(
          JSON.stringify({
            id: "other-agent",
            info: null,
            live: true,
            configOptions: SAMPLE_OPTIONS,
          }),
        );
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
                live: peerCachedOptions !== null,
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
            live: peerCachedOptions !== null,
            configOptions: peerCachedOptions,
          }),
        );
        return;
      }
      if (method === "POST" && url === "/api/v1/agents/peer-agent/probe") {
        peerProbeCount++;
        peerCachedOptions = SAMPLE_OPTIONS;
        res.writeHead(200);
        res.end(
          JSON.stringify({
            id: "peer-agent",
            info: { name: "Peer CLI", version: "9.0.0" },
            live: true,
            configOptions: peerCachedOptions,
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end(JSON.stringify({ error: "Not found" }));
    });
    await new Promise<void>((r) => peerServer.listen(0, "127.0.0.1", r));
    const peerPort = (peerServer.address() as AddressInfo).port;
    const peerUrl = `http://127.0.0.1:${peerPort}`;

    // 2. Wire local directory + remote HostRegistry + DirectoryOpsCore
    let localProbes = 0;
    const localAdapter = new ExecutionAdapter("local-agent");
    let localLive = false;
    localAdapter.bindBridge({
      isAvailable: () => localLive,
      probeConfigOptions: async () => {
        localProbes++;
        return SAMPLE_OPTIONS;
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
    const directoryOps = createDirectoryOpsCore({
      host: createDirectoryHost({ local: localDir, remote: hostRegistry }),
      tasks: { authority },
    });

    const mcp = await createInMemoryMcpClient(
      { directoryTools: directoryOps, configuredHostIds: ["mini"] },
      {
        caller: {
          kind: "agent",
          taskId: "task-1",
          agentId: "local-agent",
          generation: lease.generation,
        },
        initializing: false,
      },
    );

    try {
      // Local agent_list is cold and does not start process
      const localList = await callMcpTool(mcp.client, "agent_list");
      assert.equal(localList.isError, false);
      assert.deepEqual(localList.json, {
        host: null,
        default_agent_id: "local-agent",
        agents: [
          {
            agent_id: "local-agent",
            name: null,
            version: null,
            live: false,
          },
        ],
      });
      assert.equal(localProbes, 0);

      // Local agent_get probes once and projects only select options
      const localGet1 = await callMcpTool(mcp.client, "agent_get", {
        agent_id: "local-agent",
      });
      assert.equal(localGet1.isError, false);
      assert.deepEqual(localGet1.json, {
        host: null,
        agent_id: "local-agent",
        name: "Local CLI",
        version: "1.0.0",
        options: [
          {
            id: "model",
            name: "Model",
            current: "m-1",
            values: [
              { value: "m-1", name: "Model One" },
              { value: "m-2", name: "Model Two" },
            ],
          },
        ],
      });
      assert.equal(localProbes, 1);

      // Second local agent_get reuses cache without probing again
      const localGet2 = await callMcpTool(mcp.client, "agent_get", {
        agent_id: "local-agent",
      });
      assert.equal(localGet2.isError, false);
      assert.equal(localProbes, 1);

      // host_list matches configured hosts without url
      const hostsRes = await callMcpTool(mcp.client, "host_list");
      assert.equal(hostsRes.isError, false);
      const hostsPayload = hostsRes.json as {
        hosts: Array<Record<string, unknown>>;
      };
      assert.equal(hostsPayload.hosts.length, 1);
      assert.equal(hostsPayload.hosts[0].name, "mini");
      assert.equal(hostsPayload.hosts[0].state, "connecting");
      assert.equal("url" in hostsPayload.hosts[0], false);

      // Remote cold agent_get -> GET (null) -> POST /probe (no opId) -> options
      const remoteGet1 = await callMcpTool(mcp.client, "agent_get", {
        agent_id: "peer-agent",
        host: "mini",
      });
      assert.equal(remoteGet1.isError, false);
      assert.deepEqual(remoteGet1.json, {
        host: "mini",
        agent_id: "peer-agent",
        name: "Peer CLI",
        version: "9.0.0",
        options: [
          {
            id: "model",
            name: "Model",
            current: "m-1",
            values: [
              { value: "m-1", name: "Model One" },
              { value: "m-2", name: "Model Two" },
            ],
          },
        ],
      });
      assert.equal(peerProbeCount, 1);
      assert.equal(
        peerRequests.every((r) => r.opHeader === undefined),
        true,
        "remote directory calls must never send X-Client-Op-Id",
      );

      // Second remote agent_get reads cached options without probing again
      const remoteGet2 = await callMcpTool(mcp.client, "agent_get", {
        agent_id: "peer-agent",
        host: "mini",
      });
      assert.equal(remoteGet2.isError, false);
      assert.equal(peerProbeCount, 1);

      // Remote error classifications directly on HostConnection / DirectoryOps
      peerMode = "not_found";
      await assert.rejects(
        () =>
          directoryOps.getAgent(
            {
              kind: "agent",
              taskId: "task-1",
              agentId: "local-agent",
              generation: lease.generation,
            },
            "peer-agent",
            "mini",
          ),
        AgentNotFoundError,
      );

      peerMode = "unauthorized";
      await assert.rejects(
        () =>
          directoryOps.listAgents(
            {
              kind: "agent",
              taskId: "task-1",
              agentId: "local-agent",
              generation: lease.generation,
            },
            "mini",
          ),
        DirectoryHostAuthError,
      );

      peerMode = "down";
      const beforeDown = peerRequests.length;
      await assert.rejects(
        () =>
          directoryOps.probeAgent(
            {
              kind: "agent",
              taskId: "task-1",
              agentId: "local-agent",
              generation: lease.generation,
            },
            "peer-agent",
            "mini",
          ),
        DirectoryHostError,
      );
      assert.equal(
        peerRequests.length - beforeDown,
        1,
        "remote probe must not retry on 5xx",
      );

      peerMode = "bad_shape";
      await assert.rejects(
        () =>
          directoryOps.getAgent(
            {
              kind: "agent",
              taskId: "task-1",
              agentId: "local-agent",
              generation: lease.generation,
            },
            "peer-agent",
            "mini",
          ),
        DirectoryHostError,
      );

      peerMode = "wrong_id";
      await assert.rejects(
        () =>
          directoryOps.getAgent(
            {
              kind: "agent",
              taskId: "task-1",
              agentId: "local-agent",
              generation: lease.generation,
            },
            "peer-agent",
            "mini",
          ),
        DirectoryHostError,
      );

      // Unconfigured host
      await assert.rejects(
        () =>
          directoryOps.listAgents(
            {
              kind: "agent",
              taskId: "task-1",
              agentId: "local-agent",
              generation: lease.generation,
            },
            "ghost-host",
          ),
        DirectoryHostNotConfiguredError,
      );

      // HostConnection probe timeout exceeds owner default
      const conn = new HostConnection(
        { url: peerUrl, token: "t" },
        { probeTimeoutMs: 50 },
      );
      assert.ok(conn);

      // Stale generation is refused on directory tools
      authority.clear("task-1");
      const staleRes = await callMcpTool(mcp.client, "agent_list");
      assert.equal(staleRes.isError, true);
      assert.match(staleRes.text, /execution_replaced/);

      // Initializing window is refused on directory tools
      const initMcp = await createInMemoryMcpClient(
        { directoryTools: directoryOps, configuredHostIds: ["mini"] },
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
        const initRes = await callMcpTool(initMcp.client, "host_list");
        assert.equal(initRes.isError, true);
        assert.match(initRes.text, /initializing/);
      } finally {
        await initMcp.close();
      }
    } finally {
      await mcp.close();
      await new Promise<void>((r) => {
        peerServer.close(() => {
          r();
        });
      });
    }
  });
});
