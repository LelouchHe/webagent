// Shared test fixture builders.
//
// Goal: let tests construct valid production objects with only the fields
// that matter for the test, without weakening production types or scattering
// `as any` casts. All builders accept `Partial<T>` overrides and merge with
// sensible defaults.

import type { EventHandlerConfig } from "../src/event-handler.ts";
import type { AgentBridge } from "../src/bridge.ts";
import type { Store } from "../src/store/index.ts";
import type { TaskManager } from "../src/task/index.ts";
import type { TaskOps } from "../src/api/index.ts";
import type { AgentEvent } from "../src/types.ts";
import {
  createLocalAgentDirectory,
  createLocalTaskHost,
  createLocalTaskServices,
  createTaskHost,
  type LocalAgentDirectory,
  type LocalTaskServices,
  type RoutedRemoteHost,
} from "../src/host/index.ts";
import type { PushService } from "../src/push-service.ts";
import {
  createTaskPhasedCommands,
  createTaskReadCommands,
  createTaskWriteCommands,
} from "../src/commands/index.ts";
import { createTaskOpsCore } from "../src/task-ops.ts";
import {
  createCoreServices,
  type CoreServicesDeps,
} from "../src/core-services.ts";
import {
  createRequestHandler,
  type RequestHandler,
  type RequestHandlerDeps,
} from "../src/http/index.ts";

export function makeEventHandlerConfig(
  overrides: Partial<EventHandlerConfig> = {},
): EventHandlerConfig {
  return {
    cancelTimeout: 10000,
    recentPathsLimit: 10,
    // A write location and ceiling so an inline agent image can be stored in
    // tests that never touch one; callers that do pass their own.
    dataDir: process.cwd(),
    imageUploadLimit: 10 * 1024 * 1024,
    ...overrides,
  };
}

/**
 * Poll for a condition with a deadline. Returns as soon as `cond()` is truthy.
 * Throws if the deadline elapses. Catches the SAME bugs as a fixed sleep (and
 * more — a bug that never produces the expected state surfaces as a clear
 * timeout, not a silent flake).
 */
export async function waitFor(
  cond: () => boolean,
  opts: { timeoutMs?: number; stepMs?: number; message?: string } = {},
): Promise<void> {
  const {
    timeoutMs = 1000,
    stepMs = 5,
    message = "waitFor condition not met",
  } = opts;
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline)
      throw new Error(`${message} (after ${timeoutMs}ms)`);
    await new Promise((r) => setTimeout(r, stepMs));
  }
}

/**
 * Subset of AgentBridge required by routes/getBridge. Mirrors the Pick<>
 * used by RequestHandlerDeps.getBridge in routes.ts.
 */
export type MockBridge = Pick<
  AgentBridge,
  | "prompt"
  | "newSession"
  | "setConfigOption"
  | "loadSession"
  | "probeConfigOptions"
  | "reloading"
  | "cancel"
  | "resolvePermission"
  | "denyPermission"
  | "restart"
>;

/** Typing helper: takes any shape that structurally matches MockBridge and
 * returns it typed as MockBridge. Prefer passing the concrete mock object
 * here so mock-specific extras (like `promptCalls`) survive via a single
 * `& typeof mock` intersection when needed. */
export function asMockBridge<T extends MockBridge>(mock: T): T {
  return mock;
}

/** Default no-op stubs for every method/property in MockBridge. Spread these
 * into a partial mock to satisfy the structural Pick<> requirement without
 * defining stubs at every test site. Keeps mock-specific extras intact. */
export function mockBridgeStubs(): MockBridge {
  return {
    reloading: false,
    newSession: async () => ({ sessionId: "", configOptions: [] }),
    loadSession: async () => ({ taskId: "", configOptions: [] }),
    setConfigOption: async () => [],
    probeConfigOptions: async () => [],
    prompt: async () => {},
    cancel: async () => {},
    resolvePermission: async () => {},
    denyPermission: async () => {},
    restart: async () => {},
  };
}

/**
 * Assemble the production Core `TaskOps` over `createTaskHost` +
 * `createLocalTaskHost` (with optional `remote` router) for tests.
 */
export function createLocalTaskOps(deps: {
  store: Store;
  tasks?: TaskManager;
  attachmentSecret?: Buffer;
  bashOutputLimit?: number;
  agentIds?: readonly string[];
  pushService?: Pick<PushService, "sendClose">;
  broadcast?: (event: AgentEvent) => void;
  cancelTimeoutMs?: number;
  remote?: RoutedRemoteHost;
  broadcastConfigUpdate?: (
    event: Extract<AgentEvent, { type: "config_option_update" }>,
  ) => void;
}): TaskOps {
  const host = createTaskHost({
    local: createLocalTaskHost({
      store: deps.store,
      tasks: deps.tasks,
      attachmentSecret: deps.attachmentSecret,
      bashOutputLimit: deps.bashOutputLimit,
      agentIds: deps.agentIds,
      pushService: deps.pushService,
      broadcast: deps.broadcast,
      cancelTimeoutMs: deps.cancelTimeoutMs,
    }),
    remote: deps.remote,
    store: deps.store,
  });
  return {
    ...createTaskReadCommands(host),
    ...createTaskWriteCommands(host),
    ...createTaskPhasedCommands(host),
    ...createTaskOpsCore({
      host,
      store: deps.store,
      tasks: deps.tasks,
      broadcastConfigUpdate: deps.broadcastConfigUpdate,
    }),
  };
}

export type TestRequestHandlerDeps = Omit<
  CoreServicesDeps,
  "agentDirectory" | "taskOps" | keyof LocalTaskServices
> &
  Partial<LocalTaskServices> & {
    taskOps?: TaskOps;
    agentIds?: string[];
    agentDirectory?: LocalAgentDirectory;
  } & Pick<
    RequestHandlerDeps,
    | "debugLevel"
    | "authStore"
    | "ticketStore"
    | "onRequestBodyReadStart"
    | "mcpEndpoint"
    | "opsClock"
  >;

/**
 * Shared test fixture wrapper that assembles Core services via the production
 * `createCoreServices` factory and returns a wired HTTP `RequestHandler`.
 */
export function createTestRequestHandler(
  deps: TestRequestHandlerDeps,
): RequestHandler {
  const { agentIds, ...coreDeps } = deps;
  const agentDirectory =
    deps.agentDirectory ??
    createLocalAgentDirectory({
      agentIds: agentIds ?? [],
      agents: deps.tasks?.agents,
    });
  const broadcast = (event: AgentEvent) => {
    deps.sseManager.broadcast(event);
  };
  const taskOps =
    deps.taskOps ??
    createLocalTaskOps({
      store: deps.store,
      tasks: deps.tasks,
      attachmentSecret: deps.attachmentSecret,
      bashOutputLimit: deps.limits.bash_output,
      agentIds: agentDirectory.list().agents.map((entry) => entry.id),
      pushService: deps.pushService,
      broadcast,
      cancelTimeoutMs: deps.limits.cancel_timeout,
      remote: deps.hostRegistry,
      broadcastConfigUpdate: broadcast,
    });
  const localTaskServices = createLocalTaskServices({
    store: deps.store,
    tasks: deps.tasks,
    taskOps,
    agentDirectory,
    hostRegistry: deps.hostRegistry,
    broadcast,
  });
  const coreServices = createCoreServices({
    ...localTaskServices,
    ...coreDeps,
    taskOps,
    agentDirectory,
  });
  return createRequestHandler({
    ...coreServices,
    sseManager: deps.sseManager,
    publicDir: deps.publicDir,
    dataDir: deps.dataDir,
    limits: deps.limits,
    debugLevel: deps.debugLevel,
    authStore: deps.authStore,
    ticketStore: deps.ticketStore,
    onRequestBodyReadStart: deps.onRequestBodyReadStart,
    attachmentSecret: deps.attachmentSecret,
    mcpEndpoint: deps.mcpEndpoint,
    opsClock: deps.opsClock,
  });
}
