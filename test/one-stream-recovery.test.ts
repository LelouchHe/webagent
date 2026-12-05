import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import {
  SyncFeedConsumer,
  type SyncFeedEntry,
} from "../src/shared/sync/index.ts";
import { TOKEN_STORAGE_KEY } from "../public/js/login-core.ts";
import { resetState, setupDOM, teardownDOM } from "./frontend-setup.ts";
import { RegressionForwarder } from "./regression/forwarder.ts";
import {
  createAddressingNode,
  type AddressingNode,
} from "./remote-addressing-helpers.ts";
import {
  countFrames,
  hasLinkedTasksClient,
  openSseStream,
  seedLocalTask,
  seedRemoteChildEdge,
  waitUntil,
  type SseStreamHandle,
} from "./remote-sse-helpers.ts";

async function startRealBrowser(
  node: AddressingNode,
  taskId: string | null,
  opts: {
    delayAgents?: Promise<void>;
    delayTask?: Promise<void>;
    fetchOverride?: (
      url: string,
      init?: RequestInit,
    ) => Promise<Response | null> | null;
    ready?: boolean;
  } = {},
) {
  const originalFetch = globalThis.fetch;
  const originalSharedWorker = globalThis.SharedWorker;
  const { state, dom } = await import("../public/js/state.ts");
  const connection = await import("../public/js/connection.ts");
  resetState(state, dom);
  (globalThis as Record<string, unknown>).SharedWorker = undefined;
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    if (url === "/api/v1/agents" && opts.delayAgents) {
      await opts.delayAgents;
    }
    if (
      url.includes("/api/v1/tasks/") &&
      !url.includes("/snapshot") &&
      opts.delayTask
    ) {
      await opts.delayTask;
    }
    const overridden = await opts.fetchOverride?.(url, init);
    if (overridden) return overridden;
    return originalFetch(
      url.startsWith("http") ? input : `${node.origin}${url}`,
      init,
    );
  };
  localStorage.setItem(TOKEN_STORAGE_KEY, node.userToken);
  location.hash = taskId ?? "";
  connection.connect();
  if (opts.ready !== false) {
    await waitUntil(
      () =>
        state.taskId === taskId &&
        state.clientId !== null &&
        document.body.textContent !== "",
      3_000,
    );
  }
  return {
    state,
    async restore() {
      globalThis.fetch = originalFetch;
      (globalThis as Record<string, unknown>).SharedWorker =
        originalSharedWorker;
    },
  };
}

describe("14a one-stream recovery acceptance (5, 6, 7, 8)", () => {
  before(() => {
    setupDOM();
  });
  after(() => {
    teardownDOM();
  });

  it("resync during startup and active topology rehydration keeps the physical client", async () => {
    const node = await createAddressingNode({
      name: "startup-resync",
      enableSseRelay: true,
    });
    const originalFetch = globalThis.fetch;
    const startupTask = seedLocalTask(
      node,
      "startup-message-task",
      node.store.rootTaskId,
      "Startup consumed",
    );
    let releaseTask!: () => void;
    const taskGate = new Promise<void>((resolve) => {
      releaseTask = resolve;
    });
    let consumeCalls = 0;
    let browser: Awaited<ReturnType<typeof startRealBrowser>> | null = null;
    try {
      history.replaceState(null, "", "/?message=startup-message");
      browser = await startRealBrowser(node, null, {
        delayTask: taskGate,
        fetchOverride: async (url) => {
          if (url === "/api/v1/messages/startup-message/consume") {
            consumeCalls += 1;
            return new Response(
              JSON.stringify({
                taskId: startupTask.id,
                alreadyConsumed: false,
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
          return null;
        },
        ready: false,
      });
      await waitUntil(() => browser!.state.clientId !== null, 1_000);
      const clientId = browser.state.clientId;
      const startupEpoch = browser.state.connectionEpoch;
      await waitUntil(
        () => browser!.state.pendingNavigationTaskId !== null,
        1_000,
      );
      node.sseManager.emitResync(node.store.rootTaskId);
      await waitUntil(
        () => browser!.state.connectionEpoch > startupEpoch,
        1_000,
      );
      releaseTask();
      await waitUntil(
        () => browser!.state.taskId === startupTask.id && consumeCalls === 1,
        2_000,
      );
      assert.equal(browser.state.clientId, clientId);

      const parent = seedLocalTask(
        node,
        "startup-parent",
        node.store.rootTaskId,
        "Parent",
      );
      const child = seedLocalTask(node, "startup-child", parent.id, "Child");
      await browser.restore();
      browser = await startRealBrowser(node, child.id);
      const topology = await import("../public/js/task-topology.ts");
      await waitUntil(
        () => topology.parentOf(child.id)?.parentId === parent.id,
      );
      const activeClientId = browser.state.clientId;
      const activeEpoch = browser.state.connectionEpoch;
      let releaseRehydrate!: () => void;
      const rehydrateGate = new Promise<void>((resolve) => {
        releaseRehydrate = resolve;
      });
      const normalFetch = globalThis.fetch;
      globalThis.fetch = async (
        input: RequestInfo | URL,
        init?: RequestInit,
      ) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        const response = await normalFetch(input, init);
        if (url.split("?")[0] === `/api/v1/tasks/${child.id}`) {
          await rehydrateGate;
        }
        return response;
      };
      node.sseManager.emitResync(parent.id);
      await waitUntil(
        () => browser!.state.connectionEpoch > activeEpoch,
        1_000,
      );
      node.sseManager.broadcast({
        type: "system_message",
        taskId: child.id,
        kind: "task_archive",
        title: "Task archived",
        body: "",
      });
      releaseRehydrate();
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal(topology.parentOf(child.id), null);
      assert.equal(browser.state.clientId, activeClientId);
      globalThis.fetch = normalFetch;

      await browser.restore();
      let releaseStaleTask!: () => void;
      const staleTaskGate = new Promise<void>((resolve) => {
        releaseStaleTask = resolve;
      });
      history.replaceState(null, "", "/?message=stale-startup");
      browser = await startRealBrowser(node, null, {
        delayTask: staleTaskGate,
        fetchOverride: async (url) => {
          if (url === "/api/v1/messages/stale-startup/consume") {
            consumeCalls += 1;
            return new Response(JSON.stringify({ taskId: child.id }), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            });
          }
          return null;
        },
        ready: false,
      });
      await waitUntil(() => browser!.state.clientId !== null, 1_000);
      const beforeStaleConsume = consumeCalls;
      const staleEpoch = browser.state.connectionEpoch;
      node.sseManager.emitResync(node.store.rootTaskId);
      await waitUntil(() => browser!.state.connectionEpoch > staleEpoch, 1_000);
      browser.state.taskSwitchGen += 1;
      releaseStaleTask();
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(consumeCalls, beforeStaleConsume);
    } finally {
      await browser?.restore();
      globalThis.fetch = originalFetch;
      await node.close();
    }
  });

  it("Acceptance 5: reconnect-style recovery takes a post-signal frontier in a new feed generation", async () => {
    const backing: SyncFeedEntry<string>[] = [
      { pos: 1, prev: 0, data: "entry-1" },
    ];
    const applied: string[] = [];
    let appliedPos = 0;
    let reads = 0;
    let releaseFirstRead!: () => void;
    const firstReadGate = new Promise<void>((resolve) => {
      releaseFirstRead = resolve;
    });
    let watchConnected: (() => void) | undefined;

    const buildConsumer = (blockFirstRead: boolean) =>
      new SyncFeedConsumer<string>({
        liveness: "external",
        catchUpOnConnect: true,
        retryDelay: () => 50,
        port: {
          applied: () => appliedPos,
          apply: (entry, expected) => {
            assert.equal(expected, appliedPos);
            applied.push(entry.data);
            appliedPos = entry.pos;
            return true;
          },
          beforeCatchUp: () => ({ targetPos: backing.at(-1)?.pos ?? 0 }),
        },
        transport: {
          read: async (afterPos, _signal, opts) => {
            reads += 1;
            if (blockFirstRead) await firstReadGate;
            const upper = opts?.upTo ?? Number.MAX_SAFE_INTEGER;
            return backing.filter((e) => e.pos > afterPos && e.pos <= upper);
          },
          watch: (input) => {
            watchConnected = () => {
              input.connected();
            };
            return new Promise<void>((resolve) => {
              input.signal.addEventListener(
                "abort",
                () => {
                  resolve();
                },
                {
                  once: true,
                },
              );
            });
          },
        },
      });
    const oldConsumer = buildConsumer(true);
    oldConsumer.start();
    try {
      await waitUntil(() => typeof watchConnected === "function", 1_000);
      const connected = watchConnected;
      assert.ok(connected);
      connected();
      await waitUntil(() => reads === 1, 1_000);
      backing.push({ pos: 2, prev: 1, data: "entry-2-after-resync" });
      oldConsumer.stop();
      (releaseFirstRead as (() => void) | null)?.();
      watchConnected = undefined;
      const freshConsumer = buildConsumer(false);
      freshConsumer.start();
      await waitUntil(() => typeof watchConnected === "function", 1_000);
      const freshConnected = watchConnected;
      assert.ok(freshConnected);
      (freshConnected as () => void)();
      await waitUntil(() => reads >= 2, 1_000);
      await waitUntil(() => appliedPos === 2, 1_000);
      assert.deepEqual(applied, ["entry-1", "entry-2-after-resync"]);
      freshConsumer.stop();
    } finally {
      oldConsumer.stop();
    }
  });

  it("Acceptance 6: round-trip delegation (A:X -> B:Y -> A:Z) outage recovery, unchanged clientId, no resync loop, bounded reconnects", async () => {
    const nodeA = await createAddressingNode({
      name: "A",
      enableSseRelay: true,
      sseRetryDelay: () => 40,
    });
    const nodeB = await createAddressingNode({
      name: "B",
      enableSseRelay: true,
      sseRetryDelay: () => 40,
    });
    let fwdToA: RegressionForwarder | null = null;
    let browserA: SseStreamHandle | null = null;
    let browserBWire: SseStreamHandle | null = null;
    let browserB: Awaited<ReturnType<typeof startRealBrowser>> | null = null;
    try {
      fwdToA = await RegressionForwarder.start(nodeA.origin, {
        post: "/api/v1/link/entries",
        watch: "/api/v1/events/stream?source=link",
      });
      const tokenForBonA = await nodeA.mintPeerToken("B");
      const tokenForAonB = await nodeB.mintPeerToken("A");

      await nodeA.wirePeers(
        [{ alias: "B", target: nodeB, token: tokenForAonB }],
        { deferStart: true },
      );
      // Wire B -> A through the forwarder so we can cleanly cut B->A linked-tasks
      await nodeB.wirePeers(
        [
          {
            alias: "A",
            target: {
              ...nodeA,
              origin: fwdToA.origin,
            },
            token: tokenForBonA,
          },
        ],
        { deferStart: true },
      );
      nodeA.startPeers();
      nodeB.startPeers();

      await waitUntil(
        () =>
          hasLinkedTasksClient(nodeA, "B") && hasLinkedTasksClient(nodeB, "A"),
        3_000,
      );

      // Round-trip chain: A:X -> B:Y -> A:Z, plus unrelated local branch B:U
      const taskX = seedLocalTask(nodeA, "ax-rt", nodeA.store.rootTaskId, "X");
      const taskY = seedRemoteChildEdge({
        hub: nodeA,
        owner: nodeB,
        hostAlias: "B",
        hubAliasOnOwner: "A",
        localParentId: taskX.id,
        remoteTaskId: "by-rt",
        title: "Y",
      });
      const taskZ = seedRemoteChildEdge({
        hub: nodeB,
        owner: nodeA,
        hostAlias: "A",
        hubAliasOnOwner: "B",
        localParentId: taskY.id,
        remoteTaskId: "az-rt",
        title: "Z",
      });
      const unrelatedU = seedLocalTask(
        nodeB,
        "bu-unrelated",
        nodeB.store.rootTaskId,
        "U",
      );

      browserA = await openSseStream(nodeA);
      browserBWire = await openSseStream(nodeB);
      const clientIdABefore = browserA.connectedFrames[0].json!.clientId;
      browserB = await startRealBrowser(nodeB, taskZ.id);
      const clientIdBBefore = browserB.state.clientId;
      nodeA.store.saveEvent(
        taskZ.id,
        "bash_command",
        { command: "printf complete" },
        { from_ref: "user" },
      );
      await waitUntil(
        () => document.body.textContent.includes("printf complete"),
        3_000,
      );
      await waitUntil(() => browserB!.state.currentBashEl !== null, 1_000);
      nodeA.sseManager.broadcast({
        type: "bash_output",
        taskId: taskZ.id,
        stream: "stdout",
        text: "com",
      });
      await waitUntil(
        () =>
          document
            .querySelector(".bash-output")
            ?.textContent.includes("com") === true,
        3_000,
      );
      const bConnectsBefore = nodeB.relayConnects.length;
      const aConnectsBefore = nodeA.relayConnects.length;

      // Break B->A linked-tasks
      fwdToA.disconnect("linked-tasks");
      await waitUntil(() => !hasLinkedTasksClient(nodeA, "B"), 2_000);

      // Write persisted event on A:Z during outage
      nodeA.store.saveEvent(
        taskZ.id,
        "bash_result",
        { output: "complete\n", code: 0, signal: null },
        { from_ref: "system" },
      );
      await waitUntil(() => !hasLinkedTasksClient(nodeA, "B"), 2_000);
      assert.equal(
        document.querySelector(".bash-output")?.textContent,
        "com",
        "owner result must stay missing during the outage",
      );

      // Restore B->A linked-tasks -> NO subsequent frames on Z
      fwdToA.connect("linked-tasks");
      await waitUntil(
        () =>
          countFrames(
            browserBWire!,
            (f) => f.json?.type === "resync" && f.json.taskId === taskY.id,
          ) === 1 &&
          countFrames(
            browserA!,
            (f) => f.json?.type === "resync" && f.json.taskId === taskX.id,
          ) === 1,
        3_000,
        "expected propagated resync on browserA (X)",
      );

      // Wait briefly to ensure no loop / no duplicate resyncs / no extra reconnects
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(
        countFrames(
          browserBWire,
          (f) => f.json?.type === "resync" && f.json.taskId === unrelatedU.id,
        ),
        0,
        "unrelated local branch U receives zero resync",
      );
      assert.equal(
        countFrames(browserA, (f) => f.json?.type === "resync"),
        1,
      );
      assert.equal(browserA.isEnded(), false);
      assert.equal(browserA.connectedFrames[0].json!.clientId, clientIdABefore);
      assert.equal(
        nodeB.relayConnects.length,
        bConnectsBefore + 1,
        "bounded to exactly 1 reconnect on B->A",
      );
      assert.equal(
        nodeA.relayConnects.length,
        aConnectsBefore,
        "A->B link stayed uninterrupted",
      );
      await waitUntil(
        () =>
          document.querySelector(".bash-output")?.textContent === "complete\n",
        3_000,
        "real browser recovery must repair the partial bash block without a later frame",
      );
      assert.equal(browserB.state.clientId, clientIdBBefore);
      fwdToA.disconnect("linked-tasks");
      await waitUntil(() => !hasLinkedTasksClient(nodeA, "B"), 2_000);
      nodeA.store.saveEvent(
        taskZ.id,
        "assistant_message",
        { text: "second-after-focus" },
        { from_ref: "agent" },
      );
      fwdToA.connect("linked-tasks");
      await waitUntil(
        () => document.body.textContent.includes("second-after-focus"),
        3_000,
        "an active-gate resync must run another catch-up",
      );
    } finally {
      await browserB?.restore();
      browserA?.close();
      browserBWire?.close();
      await fwdToA?.close();
      await nodeA.close();
      await nodeB.close();
    }
  });

  it("Acceptance 7: three independent instances (A -> B -> C) live output + B->C break & resync recovery on A", async () => {
    const nodeA = await createAddressingNode({
      name: "A",
      enableSseRelay: true,
      sseRetryDelay: () => 40,
    });
    const nodeB = await createAddressingNode({
      name: "B",
      enableSseRelay: true,
      sseRetryDelay: () => 40,
    });
    const nodeC = await createAddressingNode({
      name: "C",
      enableSseRelay: true,
      sseRetryDelay: () => 40,
    });
    let fwdBtoC: RegressionForwarder | null = null;
    let browserA: Awaited<ReturnType<typeof startRealBrowser>> | null = null;
    let browserAWire: SseStreamHandle | null = null;
    try {
      fwdBtoC = await RegressionForwarder.start(nodeC.origin, {
        post: "/api/v1/link/entries",
        watch: "/api/v1/events/stream?source=link",
      });
      const tokenBonC = await nodeC.mintPeerToken("B");
      await nodeB.wirePeers([
        {
          alias: "C",
          target: { ...nodeC, origin: fwdBtoC.origin },
          token: tokenBonC,
        },
      ]);
      await nodeA.wirePeers([{ alias: "B", target: nodeB }]);
      await waitUntil(
        () =>
          hasLinkedTasksClient(nodeB, "A") && hasLinkedTasksClient(nodeC, "B"),
        3_000,
      );

      const taskY = seedRemoteChildEdge({
        hub: nodeA,
        owner: nodeB,
        hostAlias: "B",
        hubAliasOnOwner: "A",
        localParentId: nodeA.store.rootTaskId,
        remoteTaskId: "b-y-3hop",
        title: "BY",
      });
      const taskW = seedRemoteChildEdge({
        hub: nodeB,
        owner: nodeC,
        hostAlias: "C",
        hubAliasOnOwner: "B",
        localParentId: taskY.id,
        remoteTaskId: "c-w-3hop",
        title: "CW",
      });

      browserAWire = await openSseStream(nodeA);
      browserA = await startRealBrowser(nodeA, taskW.id);
      const clientIdA = browserA.state.clientId;

      // Live output from C appears in A's browser
      nodeC.sseManager.broadcast({
        type: "message_chunk",
        taskId: taskW.id,
        text: "live-from-C",
      });
      await waitUntil(
        () => document.body.textContent.includes("live-from-C"),
        3_000,
      );

      // Break B->C linked-tasks, commit persisted event on C during outage
      fwdBtoC.disconnect("linked-tasks");
      await waitUntil(() => !hasLinkedTasksClient(nodeC, "B"), 2_000);
      nodeC.store.saveEvent(
        taskW.id,
        "assistant_message",
        { text: "missed-on-C-3hop" },
        { from_ref: "agent" },
      );

      // Restore B->C -> B emits resync{root: Y} -> A emits resync{taskId: A.root} to browserA
      fwdBtoC.connect("linked-tasks");
      await waitUntil(
        () =>
          countFrames(
            browserAWire!,
            (f) =>
              f.json?.type === "resync" &&
              f.json.taskId === nodeA.store.rootTaskId,
          ) === 1,
        3_000,
        "A's browser must receive propagated resync when B->C recovers",
      );
      await waitUntil(
        () => document.body.textContent.includes("missed-on-C-3hop") === true,
        3_000,
        "A's browser recovery must render C's missed entry without a later frame",
      );
      fwdBtoC.disconnect("linked-tasks");
      await waitUntil(() => !hasLinkedTasksClient(nodeC, "B"), 2_000);
      nodeC.store.saveEvent(
        taskW.id,
        "assistant_message",
        { text: "second-three-hop" },
        { from_ref: "agent" },
      );
      fwdBtoC.connect("linked-tasks");
      await waitUntil(
        () => document.body.textContent.includes("second-three-hop"),
        3_000,
        "an active three-hop feed must run another resync catch-up",
      );
      assert.equal(browserA.state.clientId, clientIdA);
    } finally {
      await browserA?.restore();
      browserAWire?.close();
      await fwdBtoC?.close();
      await nodeA.close();
      await nodeB.close();
      await nodeC.close();
    }
  });

  it("Acceptance 8: outage child_title updates browser task tree, switcher, and rendered @ refs; unarchive child_left emits local resync only without kicking owner", async () => {
    const nodeA = await createAddressingNode({
      name: "A",
      enableSseRelay: true,
      sseRetryDelay: () => 40,
    });
    const nodeB = await createAddressingNode({
      name: "B",
      enableSseRelay: true,
      sseRetryDelay: () => 40,
    });
    let fwdAtoB: RegressionForwarder | null = null;
    let browserA: Awaited<ReturnType<typeof startRealBrowser>> | null = null;
    let browserAWire: SseStreamHandle | null = null;
    let ownerBrowser: Awaited<ReturnType<typeof startRealBrowser>> | null =
      null;
    let observerLinkedOnA: SseStreamHandle | null = null;
    try {
      fwdAtoB = await RegressionForwarder.start(nodeB.origin, {
        post: "/api/v1/link/entries",
        watch: "/api/v1/events/stream?source=link",
      });
      const tokenAonB = await nodeB.mintPeerToken("A");
      const tokenBonA = await nodeA.mintPeerToken("B");

      await nodeA.wirePeers(
        [
          {
            alias: "B",
            target: { ...nodeB, origin: fwdAtoB.origin },
            token: tokenAonB,
          },
        ],
        { deferStart: true },
      );
      await nodeB.wirePeers([{ alias: "A", target: nodeA, token: tokenBonA }], {
        deferStart: true,
      });

      const parentP = seedLocalTask(
        nodeA,
        "p-list-facts",
        nodeA.store.rootTaskId,
        "ParentP",
      );
      const childX = seedRemoteChildEdge({
        hub: nodeA,
        owner: nodeB,
        hostAlias: "B",
        hubAliasOnOwner: "A",
        localParentId: parentP.id,
        remoteTaskId: "x-list-facts",
        title: "OldName",
      });
      const ownerChild = seedRemoteChildEdge({
        hub: nodeA,
        owner: nodeB,
        hostAlias: "B",
        hubAliasOnOwner: "A",
        localParentId: parentP.id,
        remoteTaskId: "owner-child-list-facts",
        title: "OwnerChild",
      });
      const roundTripZ = seedRemoteChildEdge({
        hub: nodeB,
        owner: nodeA,
        hostAlias: "A",
        hubAliasOnOwner: "B",
        localParentId: childX.id,
        remoteTaskId: "z-list-facts",
        title: "RoundTripZ",
      });
      nodeA.startPeers();
      nodeB.startPeers();
      await waitUntil(
        () =>
          hasLinkedTasksClient(nodeA, "B") && hasLinkedTasksClient(nodeB, "A"),
        3_000,
      );

      observerLinkedOnA = await openSseStream(nodeB, {
        token: tokenAonB,
        source: "linked-tasks",
      });
      nodeB.sseManager.emitResync(childX.id);
      await waitUntil(
        () =>
          countFrames(
            observerLinkedOnA!,
            (frame) =>
              frame.json?.type === "resync" && frame.json.root === childX.id,
          ) === 1,
        1_000,
        "round-trip observer must first prove its mount is reachable",
      );

      browserA = await startRealBrowser(nodeA, parentP.id);
      browserAWire = await openSseStream(nodeA);

      const refMarks = await import("../public/js/task-ref-marks.ts");
      const commands = await import("../public/js/commands.ts");
      const topology = await import("../public/js/task-topology.ts");
      const { dom } = await import("../public/js/state.ts");

      // Simulate X having been created/seen on this open connection, and render an @OldName ref in the DOM
      refMarks.noteTaskCreated(childX.id, "OldName");
      const rowEl = document.createElement("div");
      const refEl = document.createElement("span");
      refEl.className = "task-ref";
      refEl.textContent = "@OldName";
      rowEl.appendChild(refEl);
      document.body.appendChild(rowEl);
      refMarks.registerTaskRefRow(rowEl, refEl, childX.id, "OldName");
      refMarks.noteTaskCreated(roundTripZ.id, "RoundTripZ");
      const deepRow = document.createElement("div");
      const deepRef = document.createElement("span");
      deepRef.className = "task-ref";
      deepRef.textContent = "@RoundTripZ";
      deepRow.appendChild(deepRef);
      document.body.appendChild(deepRow);
      refMarks.registerTaskRefRow(
        deepRow,
        deepRef,
        roundTripZ.id,
        "RoundTripZ",
      );
      dom.input.value = "/switch ";
      commands.updateSlashMenu();
      try {
        await waitUntil(
          () =>
            dom.slashMenu.textContent.includes("OldName") &&
            typeof topology.taskTreeSource.read() === "object",
          3_000,
        );
      } catch (error) {
        throw new Error(
          `switcher text: ${dom.slashMenu.textContent}; tree: ${JSON.stringify(topology.taskTreeSource.read())}`,
          { cause: error },
        );
      }

      // 1) Break A->B linked-tasks AND pause A->B link replay
      fwdAtoB.disconnect("linked-tasks");
      fwdAtoB.disconnect("watch");
      await waitUntil(
        () =>
          [...nodeB.sseManager.clients.values()].filter(
            (client) =>
              client.source === "linked-tasks" && client.tokenName === "A",
          ).length === 1,
        2_000,
        "only the direct observer remains while A->B is disconnected",
      );

      // 2) Rename remote child X on B during outage (enqueues child_title in B's outbox)
      nodeB.store.updateTaskTitle(childX.id, "NewTitle");

      // 3) Restore linked-tasks FIRST while link is still paused
      const resyncsBeforeLink = countFrames(
        browserAWire,
        (f) => f.json?.type === "resync" && f.json.taskId === parentP.id,
      );
      fwdAtoB.connect("linked-tasks");
      await waitUntil(
        () =>
          countFrames(
            browserAWire!,
            (f) => f.json?.type === "resync" && f.json.taskId === parentP.id,
          ) > resyncsBeforeLink,
        3_000,
      );
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.ok(
        dom.slashMenu.textContent.includes("OldName"),
        "linked-task recovery must retain the pre-link title",
      );
      assert.ok(
        !dom.slashMenu.textContent.includes("NewTitle"),
        "link fact must not be invented by the linked-task recovery",
      );

      // 4) Release link -> A applies child_title -> emits local resync{taskId: parentP.id} ONLY to tasks
      const resyncsBeforeRelease = countFrames(
        browserAWire,
        (f) => f.json?.type === "resync" && f.json.taskId === parentP.id,
      );
      const linkedResyncsBeforeRelease = countFrames(
        observerLinkedOnA,
        (f) => f.json?.type === "resync",
      );
      fwdAtoB.connect("watch");
      await waitUntil(
        () =>
          countFrames(
            browserAWire!,
            (f) => f.json?.type === "resync" && f.json.taskId === parentP.id,
          ) > resyncsBeforeRelease,
        3_000,
        "hub A must emit local resync on child_title apply",
      );
      await waitUntil(
        () => dom.slashMenu.textContent.includes("NewTitle"),
        1_500,
        "the real switcher must repaint from the local resync",
      );
      assert.ok(
        refEl.textContent.includes("NewTitle"),
        `rendered @ ref must show NewTitle, got: ${refEl.textContent}`,
      );
      // Verify child_title was NOT emitted as task_deleted or forwarded to linked-tasks
      assert.equal(
        countFrames(observerLinkedOnA, (f) => f.json?.type === "resync"),
        linkedResyncsBeforeRelease,
        "local link resync must NOT be sent to linked-tasks subscribers",
      );

      // 5) child_left via unarchive on B (task X still exists locally on B!)
      const resyncsBeforeUnarchive = countFrames(
        browserAWire,
        (f) => f.json?.type === "resync" && f.json.taskId === parentP.id,
      );
      nodeB.store.archiveTask(childX.id);
      nodeB.store.unarchiveTask(childX.id);
      await waitUntil(
        () =>
          countFrames(
            browserAWire!,
            (f) => f.json?.type === "resync" && f.json.taskId === parentP.id,
          ) > resyncsBeforeUnarchive,
        3_000,
        "hub A must emit local resync on child_left apply",
      );
      await waitUntil(
        () => !dom.slashMenu.textContent.includes("NewTitle"),
        1_500,
        "the real switcher must remove the child after child_left",
      );
      assert.equal(
        countFrames(
          browserAWire,
          (f) => f.json?.type === "task_deleted" && f.json.taskId === childX.id,
        ),
        0,
        "child_left must NOT be translated into task_deleted",
      );
      // Owner B's own browser viewing X is NOT kicked away and task X still exists on B
      assert.ok(
        nodeB.store.getTask(childX.id),
        "unarchived task still exists on owner B",
      );
      assert.equal(
        countFrames(observerLinkedOnA, (f) => f.json?.type === "resync"),
        linkedResyncsBeforeRelease,
      );
      const resyncReferenceState = deepRef.getAttribute("data-ref-state");
      const resyncClientId = browserA.state.clientId;
      const physicalClient = nodeA.sseManager.clients.get(resyncClientId!);
      assert.ok(physicalClient, "browser resync keeps its physical client");
      physicalClient.res.end();
      await waitUntil(
        () =>
          browserA!.state.clientId !== null &&
          browserA!.state.clientId !== resyncClientId,
        5_000,
        "real disconnect must open a replacement physical stream",
      );
      await waitUntil(
        () => deepRef.getAttribute("data-ref-state") === resyncReferenceState,
        3_000,
        "resync and physical reconnect must classify an uncovered descendant identically",
      );

      await browserA.restore();
      browserA = null;
      browserA = await startRealBrowser(nodeA, ownerChild.id);
      await waitUntil(
        () => topology.parentOf(ownerChild.id)?.parentId === parentP.id,
      );
      const detailClientId = browserA.state.clientId;
      const detailEpoch = browserA.state.connectionEpoch;
      nodeA.sseManager.emitResync(parentP.id);
      await waitUntil(
        () => browserA!.state.connectionEpoch > detailEpoch,
        1_000,
      );
      await waitUntil(
        () => topology.parentOf(ownerChild.id)?.parentId === parentP.id,
      );
      assert.equal(browserA.state.clientId, detailClientId);
      await browserA.restore();
      browserA = null;
      ownerBrowser = await startRealBrowser(nodeB, ownerChild.id);
      const ownerClientId = ownerBrowser.state.clientId;
      nodeB.store.archiveTask(ownerChild.id);
      nodeB.store.unarchiveTask(ownerChild.id);
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(ownerBrowser.state.taskId, ownerChild.id);
      assert.equal(ownerBrowser.state.clientId, ownerClientId);

      rowEl.remove();
      deepRow.remove();
    } finally {
      await browserA?.restore();
      browserAWire?.close();
      await ownerBrowser?.restore();
      observerLinkedOnA?.close();
      await fwdAtoB?.close();
      await nodeA.close();
      await nodeB.close();
    }
  });
});
