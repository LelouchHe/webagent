import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { AgentRegistry, AgentUnavailableError } from "../src/agent-registry.ts";
import { AuthStore } from "../src/auth-store.ts";
import { ExecutionAuthority } from "../src/execution-authority.ts";
import {
  createLocalSseFacts,
  HostRegistry,
  LinkSyncHubConsumer,
  LinkSyncOwner,
  LinkedTasksStream,
  type HostUnreachableReason,
} from "../src/host/index.ts";

type HostConfig = { url: string; token: string };
type HostFetch = typeof globalThis.fetch;
import { CapabilityStore, createMcpEndpoint } from "../src/mcp/index.ts";
import { SseManager } from "../src/sse-manager.ts";
import type { StreamClock } from "../src/shared/stream-supervisor.ts";
import { Store } from "../src/store/index.ts";
import { TaskManager } from "../src/task/index.ts";
import { TaskStateManager } from "../src/task-state.ts";
import type { ConfigOption } from "../src/types.ts";
import {
  createLocalTaskOps,
  createTestRequestHandler,
  mockBridgeStubs,
  type MockBridge,
} from "./fixtures.ts";

export interface RecordedOutboundRequest {
  from: string;
  toHost: string;
  method: string;
  url: string;
  path: string;
  parentsScope: string | null;
  clientOpId: string | null;
  authorization: string | null;
  bodyText: string | null;
}

export type FetchInterceptor = (
  input: string | URL | Request,
  init: RequestInit | undefined,
  next: HostFetch,
) => Promise<Response>;

export interface PeerLinkSpec {
  alias: string;
  target: AddressingNode;
  token?: string;
}

export interface AddressingNodeOptions {
  name: string;
  dir?: string;
  agentIds?: readonly string[];
  defaultAgentId?: string;
  forwardTimeoutMs?: number;
  peers?: PeerLinkSpec[];
  fetchInterceptor?: FetchInterceptor;
  requestInterceptor?: (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    next: () => Promise<void>,
  ) => Promise<void>;
  executionAvailable?: boolean;
  skipEnsureRoot?: boolean;
  enableSseRelay?: boolean;
  sseRetryDelay?: (failures: number) => number;
  sseClock?: Partial<StreamClock>;
}

export interface NodeCounters {
  prompts: number;
  promptAccepted: number;
  compacts: number;
  compactAccepted: number;
  titleWrites: number;
  cancels: number;
  permissionResponses: number;
  configWrites: Array<{ sessionId: string; id: string; value: string }>;
  sessionsCreated: number;
  reloads: Record<string, number>;
}

export interface AddressingNode {
  name: string;
  dir: string;
  origin: string;
  port: number;
  store: Store;
  tasks: TaskManager;
  authStore: AuthStore;
  capabilities: CapabilityStore;
  hostRegistry: HostRegistry;
  sseManager: SseManager;
  relayConnects: Array<{ host: string }>;
  relayFailures: Array<{
    host: string;
    reason: HostUnreachableReason;
  }>;
  userToken: string;
  peerTokens: Map<string, string>;
  counters: NodeCounters;
  outbound: RecordedOutboundRequest[];
  pendingPermissions: Map<string, { requestId: string; toolName: string }>;
  attachmentSecret: Buffer;
  setFetchInterceptor(fn: FetchInterceptor | undefined): void;
  setRequestInterceptor(
    fn:
      | ((
          req: http.IncomingMessage,
          res: http.ServerResponse,
          next: () => Promise<void>,
        ) => Promise<void>)
      | undefined,
  ): void;
  setNewSessionHook(fn: (() => Promise<void>) | undefined): void;
  setSetConfigOptionHook(
    fn: ((id: string, value: string | boolean) => Promise<void>) | undefined,
  ): void;
  setEnsureResumedHook(fn: ((taskId: string) => void) | undefined): void;
  setSetConfigReadInputHook(fn: ((taskId: string) => void) | undefined): void;
  setExecutionAvailable(available: boolean): void;
  mintPeerToken(name: string): Promise<string>;
  wirePeers(
    peers: PeerLinkSpec[],
    opts?: { deferStart?: boolean },
  ): Promise<void>;
  startPeers(): void;
  opsCount(): number;
  restart(peers?: PeerLinkSpec[], opts?: { keepPort?: boolean }): Promise<void>;
  close(opts?: { keepDir?: boolean }): Promise<void>;
}

function defaultConfigOptions(agentId: string): ConfigOption[] {
  return [
    {
      id: "model",
      name: "Model",
      category: "model",
      currentValue: `${agentId}-default-model`,
      options: [
        { value: `${agentId}-default-model`, name: "Default" },
        { value: `${agentId}-alt-model`, name: "Alt" },
      ],
    },
    {
      id: "reasoning_effort",
      name: "Thinking",
      category: "thought_level",
      currentValue: "medium",
      options: [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
      ],
    },
  ];
}

function buildAgentRegistry(
  agentIds: readonly string[],
  defaultAgentId: string,
  counters: NodeCounters,
  pendingPermissions: Map<string, { requestId: string; toolName: string }>,
  isExecutionAvailable: () => boolean,
  getNewSessionHook: () => (() => Promise<void>) | undefined,
  getSetConfigOptionHook: () =>
    ((id: string, value: string | boolean) => Promise<void>) | undefined,
): AgentRegistry {
  const agents: Record<string, { cmd: string }> = {};
  for (const id of agentIds) {
    agents[id] = { cmd: `mock-${id}` };
  }

  const sessions = new Map<string, ConfigOption[]>();
  return new AgentRegistry({
    agents,
    defaultAgentId,
    createTransport: (agentId) => {
      const bridge: MockBridge & {
        agentId: string;
        isAvailable: () => boolean;
        start: () => Promise<void>;
        shutdown: () => Promise<void>;
        retireSession: () => void;
        promptForText: () => Promise<string>;
      } = {
        ...mockBridgeStubs(),
        restart: async () => {
          counters.reloads[agentId] = (counters.reloads[agentId] ?? 0) + 1;
        },
        agentId,
        isAvailable: () => isExecutionAvailable(),
        start: async () => {
          if (!isExecutionAvailable()) {
            throw new AgentUnavailableError(agentId, "Agent unavailable");
          }
        },
        shutdown: async () => {},
        retireSession: () => {},
        newSession: async () => {
          const hook = getNewSessionHook();
          if (hook) await hook();
          counters.sessionsCreated += 1;
          const sessionId = `sess-${agentId}-${randomUUID().slice(0, 8)}`;
          const opts = defaultConfigOptions(agentId).map((o) => ({ ...o }));
          sessions.set(sessionId, opts);
          return { sessionId, configOptions: opts };
        },
        loadSession: async (sessionId: string) => {
          const opts =
            sessions.get(sessionId) ??
            defaultConfigOptions(agentId).map((o) => ({ ...o }));
          sessions.set(sessionId, opts);
          return { taskId: sessionId, configOptions: opts };
        },
        setConfigOption: async (
          sessionId: string,
          id: string,
          value: string | boolean,
        ) => {
          const hook = getSetConfigOptionHook();
          if (hook) await hook(id, value);
          counters.configWrites.push({ sessionId, id, value: String(value) });
          const opts =
            sessions.get(sessionId) ??
            defaultConfigOptions(agentId).map((o) => ({ ...o }));
          const next: ConfigOption[] = opts.map((o) =>
            o.id === id && o.type !== "boolean"
              ? { ...o, currentValue: String(value) }
              : o,
          );
          sessions.set(sessionId, next);
          return next;
        },
        prompt: async () => {
          counters.prompts += 1;
        },
        promptForText: async () => {
          counters.compacts += 1;
          return "Compacted handoff summary.";
        },
        cancel: async () => {
          counters.cancels += 1;
        },
        resolvePermission: async (requestId: string) => {
          counters.permissionResponses += 1;
          pendingPermissions.delete(requestId);
        },
        denyPermission: async (requestId: string) => {
          counters.permissionResponses += 1;
          pendingPermissions.delete(requestId);
        },
      };
      return bridge;
    },
  });
}

export async function createAddressingNode(
  options: AddressingNodeOptions,
): Promise<AddressingNode> {
  const dir =
    options.dir ??
    mkdtempSync(join(tmpdir(), `webagent-addr-${options.name}-`));
  mkdirSync(join(dir, "public"), { recursive: true });
  const agentIds = options.agentIds ?? ["mock"];
  const defaultAgentId = options.defaultAgentId ?? agentIds[0];

  const counters: NodeCounters = {
    prompts: 0,
    promptAccepted: 0,
    compacts: 0,
    compactAccepted: 0,
    titleWrites: 0,
    cancels: 0,
    permissionResponses: 0,
    configWrites: [],
    sessionsCreated: 0,
    reloads: {},
  };
  const outbound: RecordedOutboundRequest[] = [];
  const attachmentSecret = createHash("sha256")
    .update(`attachment:${options.name}`)
    .digest();
  const pendingPermissions = new Map<
    string,
    { requestId: string; toolName: string }
  >();
  const peerTokens = new Map<string, string>();
  let fetchInterceptor = options.fetchInterceptor;
  let requestInterceptor = options.requestInterceptor;
  let newSessionHook: (() => Promise<void>) | undefined;
  let setConfigOptionHook:
    ((id: string, value: string | boolean) => Promise<void>) | undefined;
  let ensureResumedHook: ((taskId: string) => void) | undefined;
  let setConfigReadInputHook: ((taskId: string) => void) | undefined;
  let executionAvailable = options.executionAvailable ?? true;

  let store!: Store;
  let authStore!: AuthStore;
  let tasks!: TaskManager;
  let capabilities!: CapabilityStore;
  let hostRegistry!: HostRegistry;
  let linkSyncOwner!: LinkSyncOwner;
  let sseManager!: SseManager;
  const relayConnects: Array<{ host: string }> = [];
  const relayFailures: Array<{
    host: string;
    reason: HostUnreachableReason;
  }> = [];
  let server!: http.Server;
  let origin = "";
  let port = 0;
  let userToken = "";
  let currentPeers: PeerLinkSpec[] = options.peers ?? [];

  const buildHostConfigs = async (
    peers: PeerLinkSpec[],
  ): Promise<Record<string, HostConfig>> => {
    const configs: Record<string, HostConfig> = {};
    for (const peer of peers) {
      const token =
        peer.token ?? (await peer.target.mintPeerToken(options.name));
      configs[peer.alias] = {
        url: peer.target.origin,
        token,
      };
    }
    return configs;
  };

  const makeTrackedFetch = (
    hostConfigs: Record<string, HostConfig>,
  ): HostFetch => {
    const baseFetch: HostFetch = async (input, init) => {
      const rawUrl =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      const parsed = new URL(rawUrl);
      const headers = new Headers(init?.headers);
      let toHost = "unknown";
      for (const [alias, cfg] of Object.entries(hostConfigs)) {
        if (rawUrl.startsWith(cfg.url)) {
          toHost = alias;
          break;
        }
      }
      let bodyText: string | null = null;
      if (typeof init?.body === "string") {
        bodyText = init.body;
      } else if (init?.body instanceof Uint8Array) {
        bodyText = Buffer.from(init.body).toString("utf-8");
      }
      outbound.push({
        from: options.name,
        toHost,
        method: (init?.method ?? "GET").toUpperCase(),
        url: rawUrl,
        path: parsed.pathname + parsed.search,
        parentsScope: headers.get("x-webagent-parents"),
        clientOpId: headers.get("x-client-op-id"),
        authorization: headers.get("authorization"),
        bodyText,
      });
      return globalThis.fetch(input, init);
    };
    return async (input, init) => {
      if (fetchInterceptor) {
        return fetchInterceptor(input, init, baseFetch);
      }
      return baseFetch(input, init);
    };
  };

  const wrapTaskOps = (base: ReturnType<typeof createLocalTaskOps>) => ({
    ...base,
    submitPrompt(
      caller: Parameters<typeof base.submitPrompt>[0],
      opts: Parameters<typeof base.submitPrompt>[1],
    ) {
      return base.submitPrompt(caller, {
        ...opts,
        respond: (result) => {
          if (result.kind === "accepted") {
            counters.promptAccepted += 1;
          }
          opts.respond(result);
        },
      });
    },
    compact(
      caller: Parameters<typeof base.compact>[0],
      taskId: Parameters<typeof base.compact>[1],
      readInput: Parameters<typeof base.compact>[2],
      onAccepted: Parameters<typeof base.compact>[3],
    ) {
      return base.compact(caller, taskId, readInput, () => {
        counters.compactAccepted += 1;
        onAccepted();
      });
    },
    setConfig(
      caller: Parameters<typeof base.setConfig>[0],
      taskId: Parameters<typeof base.setConfig>[1],
      configId: Parameters<typeof base.setConfig>[2],
      readInput: Parameters<typeof base.setConfig>[3],
    ) {
      return base.setConfig(caller, taskId, configId, () => {
        setConfigReadInputHook?.(taskId);
        return readInput();
      });
    },
  });

  const buildSse = () => {
    if (!options.enableSseRelay) {
      sseManager = Object.assign(new SseManager(), { broadcast() {} });
      return null;
    }
    sseManager = new SseManager();
    const localSseFacts = createLocalSseFacts({ store });
    sseManager.setRelationFacts(localSseFacts);
    sseManager.setRevocationCheck(
      (tokenHash) => !authStore.hasTokenHash(tokenHash),
    );
    tasks.state.onPatch((event) => {
      sseManager.broadcast(event);
    });
    tasks.setDeliveryStatusBroadcast((event) => {
      sseManager.broadcast(event);
    });
    tasks.setRuntimeWarmBroadcast((event) => {
      sseManager.broadcast({ type: "task_runtime_warmed", ...event });
    });
    tasks.setTaskCreatedBroadcast((event) => {
      sseManager.broadcast(event);
    });
    return localSseFacts;
  };

  const createHostRegistry = (
    hostConfigs: Record<string, HostConfig>,
    localSseFacts: ReturnType<typeof createLocalSseFacts> | null,
  ) =>
    new HostRegistry(hostConfigs, {
      fetch: makeTrackedFetch(hostConfigs),
      forwardTimeoutMs: options.forwardTimeoutMs,
      listLinks: () =>
        store.listRemoteChildren().map((row) => ({
          localTaskId: row.local_task_id,
          remoteTaskId: row.remote_task_id,
          host: row.remote_host,
        })),
      ...(localSseFacts
        ? {
            createLinkWorker: ({ host, connection }) => {
              const stream = new LinkedTasksStream({
                host,
                openStream: (signal) =>
                  connection.openLinkedTasksStream(signal),
                onConnected: () => {
                  relayConnects.push({ host });
                  sseManager.emitResync(
                    localSseFacts.listRemoteChildParents(host),
                  );
                },
                onResync: (root) => {
                  const localParent = localSseFacts.resolveRemoteChildParent(
                    host,
                    root,
                  );
                  if (localParent) sseManager.emitResync([localParent]);
                },
                onFrame: (root, frame) => {
                  const localParent = localSseFacts.resolveRemoteChildParent(
                    host,
                    root,
                  );
                  if (localParent) {
                    sseManager.forwardRemoteFrame(frame, localParent);
                  }
                },
                onFailure: (reason) => {
                  relayFailures.push({ host, reason });
                },
                retryDelay: options.sseRetryDelay ?? (() => 50),
                clock: options.sseClock,
              });
              const link = new LinkSyncHubConsumer({
                host,
                store,
                transport: connection.feedTransport(),
                retryDelay: options.sseRetryDelay ?? (() => 50),
                clock: options.sseClock,
                effects: {
                  resyncLocalTasks: () => {
                    sseManager.emitLocalResync();
                  },
                },
              });
              return {
                start: () => {
                  link.start();
                  stream.start();
                },
                stop: () => {
                  link.stop();
                  stream.stop();
                },
                wakeOutbox: () => {},
              };
            },
          }
        : {}),
    });

  const boot = async (
    peers: PeerLinkSpec[],
    existingUserToken?: string,
    listenPort = 0,
  ) => {
    store = new Store(dir);
    if (!options.skipEnsureRoot) {
      store.ensureRootTask(dir);
    }
    const origUpdateTitle = store.updateTaskTitle.bind(store);
    store.updateTaskTitle = (taskId, title) => {
      counters.titleWrites += 1;
      origUpdateTitle(taskId, title);
    };
    authStore = new AuthStore(join(dir, "auth.json"));
    await authStore.load();
    if (existingUserToken) {
      userToken = existingUserToken;
    } else {
      userToken = (await authStore.addToken("browser", "api")).token;
    }

    const agents = buildAgentRegistry(
      agentIds,
      defaultAgentId,
      counters,
      pendingPermissions,
      () => executionAvailable,
      () => newSessionHook,
      () => setConfigOptionHook,
    );
    const state = new TaskStateManager();
    const authority = new ExecutionAuthority();
    tasks = new TaskManager({
      store,
      defaultCwd: dir,
      dataDir: dir,
      state,
      authority,
      agents,
    });
    capabilities = new CapabilityStore();

    const hostConfigs = await buildHostConfigs(peers);
    const localSseFacts = buildSse();
    linkSyncOwner = new LinkSyncOwner(store);
    store.onOutboxCommitted((entries) => {
      for (const entry of entries) {
        if (entry.remote_role === "parent") {
          linkSyncOwner.publish(entry.entry_id);
        }
      }
    });
    hostRegistry = createHostRegistry(hostConfigs, localSseFacts);
    tasks.setRemoteTaskDeleter((host, taskId, beforeSend) =>
      hostRegistry.deleteRemote(host, taskId, beforeSend),
    );
    const origEnsureResumed = tasks.ensureResumed.bind(tasks);
    tasks.ensureResumed = (bridge, taskId) => {
      ensureResumedHook?.(taskId);
      return origEnsureResumed(bridge, taskId);
    };

    const taskOps = wrapTaskOps(
      createLocalTaskOps({
        store,
        tasks,
        remote: hostRegistry,
        agentIds,
        ...(options.enableSseRelay
          ? {
              broadcast: (event) => {
                sseManager.broadcast(event);
              },
            }
          : {}),
      }),
    );
    const mcpEndpoint = createMcpEndpoint({
      capabilities,
      taskTools: taskOps,
      configuredHostIds: Object.keys(hostConfigs),
    });

    const handler = createTestRequestHandler({
      store,
      tasks,
      taskOps,
      agentIds: [...agentIds],
      hostRegistry,
      sseManager,
      publicDir: join(dir, "public"),
      dataDir: dir,
      limits: { bash_output: 1024, image_upload: 1024 },
      attachmentSecret,
      authStore,
      mcpEndpoint,
      linkSyncOwner,
    });

    server = http.createServer((req, res) => {
      const run = () => handler(req, res);
      if (requestInterceptor) {
        void requestInterceptor(req, res, run);
      } else {
        void run();
      }
    });
    await new Promise<void>((resolve) =>
      server.listen(listenPort, "127.0.0.1", resolve),
    );
    port = (server.address() as AddressInfo).port;
    origin = `http://127.0.0.1:${port}`;
    if (options.enableSseRelay) {
      hostRegistry.start();
    }
  };

  await boot(currentPeers);

  const shutdown = async () => {
    sseManager.stopHeartbeat();
    for (const client of [...sseManager.clients.values()]) {
      try {
        client.res.end();
      } catch {
        /* ignore */
      }
      sseManager.remove(client.id, "shutdown");
    }
    hostRegistry.stopAll();
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
      server.closeAllConnections();
    });
    tasks.dispose();
    await authStore.close();
    store.close();
  };

  const node: AddressingNode = {
    name: options.name,
    dir,
    get origin() {
      return origin;
    },
    get port() {
      return port;
    },
    get store() {
      return store;
    },
    get tasks() {
      return tasks;
    },
    get authStore() {
      return authStore;
    },
    get capabilities() {
      return capabilities;
    },
    get hostRegistry() {
      return hostRegistry;
    },
    get sseManager() {
      return sseManager;
    },
    relayConnects,
    relayFailures,
    get userToken() {
      return userToken;
    },
    peerTokens,
    counters,
    outbound,
    pendingPermissions,
    attachmentSecret,
    setFetchInterceptor(fn) {
      fetchInterceptor = fn;
    },
    setRequestInterceptor(fn) {
      requestInterceptor = fn;
    },
    setNewSessionHook(fn) {
      newSessionHook = fn;
    },
    setSetConfigOptionHook(fn) {
      setConfigOptionHook = fn;
    },
    setEnsureResumedHook(fn) {
      ensureResumedHook = fn;
    },
    setSetConfigReadInputHook(fn) {
      setConfigReadInputHook = fn;
    },
    setExecutionAvailable(available) {
      executionAvailable = available;
    },
    async mintPeerToken(name: string) {
      const existing = peerTokens.get(name);
      if (existing) return existing;
      const created = (await authStore.addToken(name, "api")).token;
      peerTokens.set(name, created);
      return created;
    },
    async wirePeers(peers: PeerLinkSpec[], opts?: { deferStart?: boolean }) {
      currentPeers = peers;
      hostRegistry.stopAll();
      const hostConfigs = await buildHostConfigs(peers);
      sseManager.stopHeartbeat();
      for (const client of [...sseManager.clients.values()]) {
        try {
          client.res.end();
        } catch {
          /* ignore */
        }
        sseManager.remove(client.id, "rewire");
      }
      const localSseFacts = buildSse();
      hostRegistry = createHostRegistry(hostConfigs, localSseFacts);
      tasks.setRemoteTaskDeleter((host, taskId, beforeSend) =>
        hostRegistry.deleteRemote(host, taskId, beforeSend),
      );
      const taskOps = wrapTaskOps(
        createLocalTaskOps({
          store,
          tasks,
          remote: hostRegistry,
          agentIds,
          ...(options.enableSseRelay
            ? {
                broadcast: (event) => {
                  sseManager.broadcast(event);
                },
              }
            : {}),
        }),
      );
      const mcpEndpoint = createMcpEndpoint({
        capabilities,
        taskTools: taskOps,
        configuredHostIds: Object.keys(hostConfigs),
      });
      const handler = createTestRequestHandler({
        store,
        tasks,
        taskOps,
        agentIds: [...agentIds],
        hostRegistry,
        sseManager,
        publicDir: join(dir, "public"),
        dataDir: dir,
        limits: { bash_output: 1024, image_upload: 1024 },
        attachmentSecret,
        authStore,
        mcpEndpoint,
        linkSyncOwner,
      });
      server.removeAllListeners("request");
      server.on("request", (req, res) => {
        const run = () => handler(req, res);
        if (requestInterceptor) {
          void requestInterceptor(req, res, run);
        } else {
          void run();
        }
      });
      if (options.enableSseRelay && !opts?.deferStart) {
        hostRegistry.start();
      }
    },
    startPeers() {
      hostRegistry.start();
    },
    opsCount() {
      const db = new Database(join(dir, "webagent.db"), { readonly: true });
      try {
        const row = db.prepare("SELECT COUNT(*) AS count FROM ops").get() as {
          count: number;
        };
        return row.count;
      } finally {
        db.close();
      }
    },
    async restart(peers?: PeerLinkSpec[], opts?: { keepPort?: boolean }) {
      if (peers) currentPeers = peers;
      const previousPort = opts?.keepPort ? port : 0;
      await shutdown();
      await boot(currentPeers, userToken, previousPort);
    },
    async close(opts?: { keepDir?: boolean }) {
      await shutdown();
      if (!opts?.keepDir) {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  };

  return node;
}

export interface HttpJsonResponse {
  status: number;
  body: unknown;
  rawText: string;
}

export async function apiRequest(
  origin: string,
  method: string,
  path: string,
  opts: {
    token?: string;
    opId?: string;
    parentsScope?: string;
    body?: unknown;
    rawBody?: string;
    signal?: AbortSignal;
    extraHeaders?: Record<string, string>;
  } = {},
): Promise<HttpJsonResponse> {
  const headers: Record<string, string> = { ...(opts.extraHeaders ?? {}) };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  if (opts.opId) headers["x-client-op-id"] = opts.opId;
  if (opts.parentsScope !== undefined) {
    headers["x-webagent-parents"] = opts.parentsScope;
  }
  let payload: string | undefined;
  if (opts.rawBody !== undefined) {
    payload = opts.rawBody;
    headers["content-type"] = "application/json";
  } else if (opts.body !== undefined) {
    payload = JSON.stringify(opts.body);
    headers["content-type"] = "application/json";
  }
  const res = await fetch(`${origin}${path}`, {
    method,
    headers,
    body: payload,
    signal: opts.signal,
  });
  const rawText = await res.text();
  let body: unknown = rawText;
  try {
    body = JSON.parse(rawText);
  } catch {
    // keep raw text
  }
  return { status: res.status, body, rawText };
}

export async function mcpToolCall(
  node: AddressingNode,
  taskId: string,
  toolName: string,
  args: Record<string, unknown>,
): Promise<{ isError: boolean; text: string; json: unknown }> {
  const agentId = node.store.getBindingAgent(taskId) ?? "mock";
  const lease = node.tasks.authority.adopt(taskId);
  const cap = node.capabilities.mint(taskId, agentId, lease.generation);
  const res = await fetch(`${node.origin}/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${cap}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: toolName, arguments: args },
    }),
  });
  assert.equal(res.status, 200);
  const payload = (await res.json()) as {
    result?: {
      isError?: boolean;
      content?: Array<{ type: string; text?: string }>;
    };
  };
  const text = payload.result?.content?.[0]?.text ?? "";
  let parsed: unknown = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    // keep raw
  }
  return { isError: Boolean(payload.result?.isError), text, json: parsed };
}
