import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.ts";
import { setLogLevel, log } from "./log.ts";
import { AgentBridge } from "./bridge.ts";
import { Store } from "./store/index.ts";
import { TaskManager, createObligationController } from "./task/index.ts";
import { TaskStateManager } from "./task-state.ts";
import { AgentRegistry } from "./agent-registry.ts";
import { ExecutionAuthority } from "./execution-authority.ts";
import { CapabilityStore } from "./mcp/index.ts";
import {
  createMcpEndpoint,
  createMcpSessionCapabilities,
} from "./mcp/index.ts";
import {
  createDirectoryHost,
  createLocalAgentDirectory,
  createLocalSseFacts,
  createLocalTaskHost,
  createLocalTaskRouting,
  createTaskRouter,
} from "./host/index.ts";
import { createTaskHost } from "./host/index.ts";
import {
  LinkSyncHubConsumer,
  LinkSyncHubPusher,
  LinkSyncOwner,
} from "./host/index.ts";
import { HostConnection, LinkedTasksStream } from "./host/index.ts";
import { retryDelay } from "./host/index.ts";
import { STREAM_STALL_TIMEOUT_MS } from "./shared/stream-supervisor.ts";
import { createDirectoryOps, createTaskOps } from "./commands/index.ts";
import { createCoreServices } from "./core-services.ts";
import { createRequestHandler } from "./http/index.ts";
import { withRequestErrorBoundary } from "./request-boundary.ts";
import { handleAgentEvent } from "./event-handler.ts";
import { PushService } from "./push-service.ts";
import { SseManager } from "./sse-manager.ts";
import { randomBytes } from "node:crypto";
import { ClientRegistry } from "./client-registry.ts";
import { startMessageCleanup, type CleanupHandle } from "./message-cleanup.ts";
import {
  startSharePreviewCleanup,
  type SharePreviewCleanupHandle,
} from "./share/cleanup.ts";
import { AuthStore } from "./auth-store.ts";
import { join as pathJoin } from "node:path";
import { resolveTasksAnchor } from "./tasks-anchor.ts";
import { runStartupChecks } from "./startup-checks.ts";
import { startE2EHeartbeatWatchdog } from "./e2e-watchdog.ts";
import { AttachmentDispatcher } from "./attachment-dispatch.ts";
import { buildBridgeEventHandlerConfig as _buildBridgeEventHandlerConfig } from "./bridge-event-config.ts";
import {
  createCounters as createAttachmentInterceptorCounters,
  type InterceptorCounters,
} from "./attachment-interceptor.ts";
import type { AgentEvent } from "./types.ts";
import { HostRegistry } from "./host/index.ts";
import type { DirectoryOps, TaskOps } from "./api/index.ts";

// Prefix all console output with ISO-ish timestamps (YYYY-MM-DD HH:MM:SS)
for (const method of ["log", "error", "warn"] as const) {
  const orig = console[method].bind(console);
  console[method] = (...args: unknown[]) => {
    const ts = new Date()
      .toLocaleString("sv-SE", { hour12: false })
      .replace(",", "");
    orig(ts, ...args);
  };
}

const config = loadConfig();
setLogLevel(config.debug.level);

// Unified startup gate: preflight (node, data_dir, port) + auth bootstrap
// (mint or refuse). Skipped via WEBAGENT_STARTUP_CHECKED=1 when a parent
// process (daemon supervisor) already ran the gate in the operator's
// foreground TTY before forking. Agents are deliberately not part of this
// gate: they start on demand, and an agent that cannot start says so with the
// real reason on first use (503).
await runStartupChecks(config);

const __dirname = fileURLToPath(new URL(".", import.meta.url));
const PUBLIC_DIR = join(__dirname, "..", config.public_dir);
const PKG_VERSION = (() => {
  try {
    const pkg = JSON.parse(
      readFileSync(join(__dirname, "..", "package.json"), "utf-8"),
    ) as { version?: string };
    return pkg.version ?? "unknown";
  } catch {
    return "unknown";
  }
})();

// --- Core dependencies ---

const store = new Store(config.data_dir);
store.ensureRootTask(config.default_cwd);
try {
  store.ops.sweep(Date.now());
} catch (err) {
  log.scope("ops").error("initial sweep failed", { error: err });
}
console.log(`[store] using ${config.data_dir}/`);

// Pin <data_dir>/tasks realpath at boot so all later anchor checks
// (file:// URI construction, permission interceptor) compare against the
// same canonical path. Defends against macOS /var → /private/var.
const tasksAnchor = resolveTasksAnchor(config.data_dir);
const attachmentDispatcher = new AttachmentDispatcher(store, tasksAnchor, {
  warn: (msg) => {
    console.warn(msg);
  },
});

// Counters + once-per-process schemaDrift signal for the permission
// auto-approve interceptor (uploads-plan v2.6 §1.4 F7). Dumped hourly.
const attachmentInterceptorCounters: InterceptorCounters =
  createAttachmentInterceptorCounters();
let lastSchemaDriftAt = 0;
const SCHEMA_DRIFT_THROTTLE_MS = 24 * 60 * 60 * 1000;
const HOURLY_MAINTENANCE_MS = 60 * 60 * 1000;

// Per-task MCP capability store; minted/revoked by TaskManager. The
// MCP endpoint authenticates against it. Tokens are in-memory
// only, so a restart invalidates every outstanding capability.
const capabilities = new CapabilityStore();
// Agent subprocesses run on the same host as WebAgent, so the MCP server
// URL is always loopback even when the HTTP listener binds elsewhere.
const mcpBaseUrl = `http://127.0.0.1:${config.port}`;
// Server-scoped collaborators. They are constructed once and injected, so the
// task runtime carries no implicit "there is only one execution container"
// assumption of its own.
const taskState = new TaskStateManager();
const executionAuthority = new ExecutionAuthority();
const taskManagerRef: { current?: TaskManager } = {};
/**
 * Agent execution environments, started on demand. Nothing is spawned here:
 * the first operation that needs an agent resolves it, and every later one
 * reuses the same single process.
 */
const agentRegistry = new AgentRegistry({
  agents: config.agents,
  defaultAgentId: config.default_agent,
  createTransport: (agentId) => createAgentTransport(agentId),
});
const obligationController = createObligationController(
  {
    submitObligationReminder: (sourceTaskId, targetTaskId) => {
      taskManagerRef.current!.submitObligationReminder(
        sourceTaskId,
        targetTaskId,
      );
    },
    emitObligationNotice: (notice) => {
      taskManagerRef.current!.emitObligationNotice(notice);
    },
  },
  { silenceMs: config.limits.silence_timeout * 60_000 },
);
const tasks = new TaskManager({
  store,
  defaultCwd: config.default_cwd,
  dataDir: config.data_dir,
  sessionCapabilities: createMcpSessionCapabilities(capabilities, mcpBaseUrl),
  state: taskState,
  authority: executionAuthority,
  agents: agentRegistry,
  obligations: obligationController,
});
taskManagerRef.current = tasks;
const sseManager = new SseManager();
const clientRegistry = new ClientRegistry();
const pushService = new PushService(
  store,
  config.data_dir,
  config.push.vapid_subject,
  {
    globalVisibilitySuppression: config.push.global_visibility_suppression,
    clientRegistry,
  },
);
console.log(`[push] VAPID public key ready`);

sseManager.onRemove((clientId) => {
  pushService.removeClient(clientId);
  clientRegistry.remove(clientId);
});
sseManager.startHeartbeat();

const authStore = new AuthStore(pathJoin(config.data_dir, "auth.json"));
const localSseFacts = createLocalSseFacts({ store });
sseManager.setRelationFacts(localSseFacts);
const linkSyncOwner = new LinkSyncOwner(store, {
  drainTask: (taskId) => {
    void tasks.drainCollaborationDeliveries(taskId);
  },
});
const hostRegistry = new HostRegistry(config.hosts, {
  listLinks: () =>
    store.listRemoteChildren().map((link) => ({
      localTaskId: link.local_task_id,
      remoteTaskId: link.remote_task_id,
      host: link.remote_host,
    })),
  createLinkWorker: ({ host, connection, onState }) => {
    const pusher = new LinkSyncHubPusher({
      host,
      store,
      transport: connection.pushTransport(),
      handoffTimeoutMs: config.limits.remote_delivery_timeout * 60_000,
      retryDelay: (attempt) => retryDelay(attempt),
      effects: {
        drainTask: (taskId) => {
          void tasks.drainCollaborationDeliveries(taskId);
        },
      },
    });
    const consumer = new LinkSyncHubConsumer({
      host,
      store,
      transport: connection.feedTransport(),
      retryDelay: (attempt) => retryDelay(attempt),
      handshakeTimeoutMs: STREAM_STALL_TIMEOUT_MS,
      clock: { now: () => performance.now() },
      onConnecting: () => {
        onState("connecting");
        pusher.setWatchOnline(false);
      },
      onConnected: () => {
        onState("connected");
        pusher.setWatchOnline(true);
        pusher.wake();
      },
      onFailure: ({ kind, error }) => {
        pusher.setWatchOnline(false);
        onState(
          "unreachable",
          kind === "stalled" ? "network" : HostConnection.failureReason(error),
        );
      },
      onProtocolError: () => {
        pusher.setWatchOnline(false);
        onState("unreachable", "invalid_response");
      },
      effects: {
        drainTask: (taskId) => {
          void tasks.drainCollaborationDeliveries(taskId);
        },
        pushed: (position) => {
          pusher.handedOffPosition(position);
        },
        resyncLocalTasks: (taskId) => {
          sseManager.emitLocalResync(taskId);
        },
      },
    });
    const linkedTasksStream = new LinkedTasksStream({
      host,
      openStream: (signal) => connection.openLinkedTasksStream(signal),
      onConnected: () => {
        sseManager.emitResync(
          localSseFacts
            .listRemoteChildEdgesForHost(host)
            .map((edge) => edge.localParentTaskId),
        );
      },
      onResync: (root) => {
        const localParent = localSseFacts.resolveRemoteChildParent(host, root);
        if (localParent) sseManager.emitResync(localParent);
      },
      onFrame: (root, frame) => {
        const localParent = localSseFacts.resolveRemoteChildParent(host, root);
        if (localParent) sseManager.forwardRemoteFrame(frame, localParent);
      },
    });
    return {
      start: () => {
        consumer.start();
        pusher.start();
        linkedTasksStream.start();
      },
      stop: () => {
        consumer.stop();
        pusher.stop();
        linkedTasksStream.stop();
      },
      wakeOutbox: () => {
        pusher.wake();
      },
    };
  },
});
store.onOutboxCommitted((entries) => {
  for (const entry of entries) {
    if (entry.remote_role === "parent") {
      linkSyncOwner.publish(entry.entry_id);
    } else {
      hostRegistry.wakeOutbox(entry.remote_host);
    }
  }
});
// In-memory image signing secret; regenerated on every restart so previously
// leaked URLs become invalid the moment the server is bounced.
const attachmentSecret = randomBytes(32);
// SSE heartbeat re-checks token hash revocation for all sources; revoked →
// connection closed within one heartbeat interval (≤15s).
sseManager.setRevocationCheck(
  (tokenHash) => !authStore.hasTokenHash(tokenHash),
);
sseManager.setAttachmentSecret(attachmentSecret);
sseManager.setLabelMapProvider((taskId) => tasks.getLabelMap(taskId));

// Broadcast runtime state patches to all SSE clients interested in the task.
tasks.state.onPatch((event) => {
  sseManager.broadcast(event);
});

tasks.setDeliveryStatusBroadcast((event) => {
  sseManager.broadcast(event);
});
// A read no longer waits for its task's execution to warm up; this is how the
// client learns the schema and commands once the restore finishes.
tasks.setRuntimeWarmBroadcast((event) => {
  sseManager.broadcast({ type: "task_runtime_warmed", ...event });
});
// Creation itself announces the new task: every manager entry point passes
// through this hook.
tasks.setTaskCreatedBroadcast((event) => {
  sseManager.broadcast(event);
});
const localAgentDirectory = createLocalAgentDirectory({
  agentIds: Object.keys(config.agents),
  agents: agentRegistry,
});
const taskHost = createTaskHost({
  local: createLocalTaskHost({
    store,
    tasks,
    attachmentSecret,
    bashOutputLimit: config.limits.bash_output,
    agentIds: Object.keys(config.agents),
    pushService,
    broadcast: (event) => {
      sseManager.broadcast(event);
    },
    cancelTimeoutMs: config.limits.cancel_timeout,
  }),
  remote: hostRegistry,
  store,
});
const taskOps: TaskOps = createTaskOps(taskHost);
const taskRouter = createTaskRouter({
  local: createLocalTaskRouting({ store }),
  remote: hostRegistry,
});
const directoryHost = createDirectoryHost({
  local: localAgentDirectory,
  remote: hostRegistry,
  authority: tasks.authority,
});
const directoryOps: DirectoryOps = createDirectoryOps(directoryHost);
tasks.setRemoteChildWakeSource((taskId) => hostRegistry.hasRemoteChild(taskId));
tasks.setRemoteTaskDeleter(taskHost.deleteRemote);
const messageCleanup: CleanupHandle = startMessageCleanup(
  store,
  config.messages.unprocessed_ttl_days,
  (pendingCount) => {
    sseManager.broadcast({ type: "inbox_count_changed", pendingCount });
  },
);
let sharePreviewCleanup: SharePreviewCleanupHandle | null = null;

// --- HTTP server ---

const coreServices = createCoreServices({
  store,
  tasks,
  taskOps,
  linkSyncOwner,
  sseManager,
  clientRegistry,
  publicDir: PUBLIC_DIR,
  dataDir: config.data_dir,
  limits: config.limits,
  agentDirectory: localAgentDirectory,
  pushService,
  serverVersion: PKG_VERSION,
  hostRegistry,
  attachmentSecret,
  shareConfig: config.share,
});

const requestHandler = createRequestHandler({
  ...coreServices,
  taskRouter,
  sseManager,
  publicDir: PUBLIC_DIR,
  dataDir: config.data_dir,
  limits: config.limits,
  debugLevel: config.debug.level,
  authStore,
  attachmentSecret,
  mcpEndpoint: createMcpEndpoint({
    capabilities,
    isTaskActive: (taskId) => tasks.isMcpSessionActive(taskId),
    taskTools: taskOps,
    directoryTools: directoryOps,
    configuredHostIds: Object.keys(config.hosts),
  }),
});

const server = createServer(withRequestErrorBoundary(requestHandler));

const hourlyMaintenanceTimer = setInterval(() => {
  log
    .scope("attachment-interceptor")
    .info("counters", { ...attachmentInterceptorCounters });
  try {
    store.ops.sweep(Date.now(), requestHandler.activeOpKeys);
  } catch (err) {
    log.scope("ops").error("sweep failed", { error: err });
  }
}, HOURLY_MAINTENANCE_MS);
hourlyMaintenanceTimer.unref();

const eventHandlerConfig = _buildBridgeEventHandlerConfig({
  cancelTimeout: config.limits.cancel_timeout,
  recentPathsLimit: config.limits.recent_paths,
  // An image the agent returns is stored like an upload, under the same root
  // and the same ceiling.
  dataDir: config.data_dir,
  imageUploadLimit: config.limits.image_upload,
  attachmentInterceptorCounters,
  shouldLogSchemaDrift: () => {
    const now = Date.now();
    if (now - lastSchemaDriftAt < SCHEMA_DRIFT_THROTTLE_MS) return false;
    lastSchemaDriftAt = now;
    return true;
  },
});

/**
 * Build one agent's transport. The bridge is injected with a session view
 * pinned to its own agent, so every task → session projection it makes is
 * verified against the binding's agent instead of trusting the caller.
 */
function createAgentTransport(agentId: string): AgentBridge {
  const agent = config.agents[agentId];
  const b = new AgentBridge(agent.cmd, store.sessionView(agentId), agentId);
  b.setAttachmentDispatcher(attachmentDispatcher);
  b.setExecutionLeaseSource(executionAuthority);

  b.on("event", (event: AgentEvent) => {
    handleAgentEvent(
      event,
      tasks,
      store,
      b,
      eventHandlerConfig,
      sseManager,
      pushService,
      clientRegistry,
    );
  });

  return b;
}

// --- Graceful shutdown ---

async function shutdown() {
  console.log("\n[server] shutting down...");
  clearInterval(hourlyMaintenanceTimer);
  hostRegistry.stopAll();
  sseManager.stopHeartbeat();
  messageCleanup.stop();
  sharePreviewCleanup?.stop();
  tasks.killAllBashProcs();
  await agentRegistry.shutdownAll();
  await authStore.close();
  store.close();
  server.close();
  process.exit(0);
}

// Test-harness liveness. Only an E2E run sets E2E_RUN_DIR; without it this
// call returns before scheduling a timer or reading any file, so production
// keeps no watchdog at all (src/e2e-watchdog.ts).
const e2eWatchdog = startE2EHeartbeatWatchdog({
  env: process.env,
  onStale: () => {
    console.warn(
      "[e2e] runner heartbeat is stale; shutting down so nothing is orphaned",
    );
    void shutdown();
  },
});
if (e2eWatchdog) console.log("[e2e] heartbeat watchdog armed");

process.on("SIGINT", () => {
  void shutdown();
});
process.on("SIGTERM", () => {
  void shutdown();
});

// SIGHUP: reload auth.json without restarting (e.g. after CLI revoked a token)
process.on("SIGHUP", () => {
  authStore.reload().then(
    () => {
      console.log("[auth] reloaded auth.json");
    },
    (err) => {
      console.error("[auth] reload failed:", err);
    },
  );
});

// --- Start ---

server.listen(config.port, config.host, () => {
  void (async () => {
    // Report the port the listener actually bound. E2E helpers allocate a
    // port per spawn and read the real one from this line rather than
    // assuming the configured value took.
    const address = server.address();
    const boundPort =
      typeof address === "object" && address ? address.port : config.port;
    // The auth gate already ran in runStartupChecks (above) — either in
    // this process or in a parent that handed off via WEBAGENT_STARTUP_
    // CHECKED. Just open the AuthStore handle the rest of the server
    // will use. If the gate ran, auth.json exists and has ≥ 1 token.
    await authStore.load();
    console.log(`[server] listening on http://localhost:${boundPort}`);
    if (config.share.enabled) {
      sharePreviewCleanup = startSharePreviewCleanup(store);
      console.log(`[share] preview gc armed (24h interval)`);
    }
    // Startup owns no execution: task metadata is ready, and every agent
    // process (including the default one and the Root's) starts on first
    // demand. A missing or broken agent binary is therefore a runtime
    // condition, never a boot gate or a daemon restart.
    tasks.hydrate();
    hostRegistry.start();
    console.log(
      `[agents] ${Object.keys(config.agents).join(", ")} start on demand`,
    );
  })();
});
