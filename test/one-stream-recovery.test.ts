import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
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
  let delayTask = opts.delayTask;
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
      delayTask
    ) {
      const gate = delayTask;
      delayTask = undefined;
      await gate;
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

  it("Acceptance 5: reconnect-style recovery takes a post-signal frontier in a new feed generation", async () => {
    const node = await createAddressingNode({
      name: "recovery-barrier",
      enableSseRelay: true,
    });
    const task = seedLocalTask(
      node,
      "recovery-barrier-task",
      node.store.rootTaskId,
      "Before",
    );
    let browser: Awaited<ReturnType<typeof startRealBrowser>> | null = null;
    try {
      browser = await startRealBrowser(node, task.id);
      const baseFetch = globalThis.fetch;
      let releaseFirst!: () => void;
      const firstGate = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      let snapshotReads = 0;
      let listReads = 0;
      globalThis.fetch = async (input, init) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        const response = await baseFetch(input, init);
        if (url.includes(`/tasks/${task.id}/snapshot`)) {
          snapshotReads += 1;
          if (snapshotReads === 1) await firstGate;
        }
        if (url.split("?")[0] === "/api/v1/tasks") {
          listReads += 1;
          if (listReads === 1) await firstGate;
        }
        return response;
      };

      const clientId = browser.state.clientId;
      node.sseManager.emitResync(task.id);
      await waitUntil(() => snapshotReads === 1 && listReads === 1, 5_000);
      const clientAfterFirst = browser.state.clientId;
      node.store.updateTaskTitle(task.id, "Latest");
      node.store.saveEvent(
        task.id,
        "assistant_message",
        { text: "after-second-resync" },
        { from_ref: "agent" },
      );
      node.sseManager.emitResync(task.id);
      await waitUntil(() => snapshotReads >= 2 && listReads >= 2, 5_000);
      releaseFirst();

      await waitUntil(
        () => document.body.textContent.includes("after-second-resync"),
        8_000,
      );
      const topology = await import("../public/js/task-topology.ts");
      await waitUntil(() => {
        const list = topology.taskListSource.read();
        return (
          Array.isArray(list) &&
          list.find((row) => row.id === task.id)?.title === "Latest"
        );
      });
      assert.notEqual(clientAfterFirst, clientId);
      assert.notEqual(browser.state.clientId, clientAfterFirst);
    } finally {
      await browser?.restore();
      await node.close();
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
        5_000,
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
        5_000,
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
        8_000,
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
      nodeA.store.saveEvent(
        taskZ.id,
        "assistant_message",
        { text: "persisted-before-ephemeral" },
        { from_ref: "agent" },
      );
      const reconnectFetch = globalThis.fetch;
      let snapshotSeen = false;
      let eventsHeld = false;
      let ephemeralSent = false;
      let releaseEvents!: () => void;
      const eventsGate = new Promise<void>((resolve) => {
        releaseEvents = resolve;
      });
      globalThis.fetch = async (input, init) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        const response = await reconnectFetch(input, init);
        if (
          url.includes(`/api/v1/tasks/${encodeURIComponent(taskZ.id)}/snapshot`)
        ) {
          snapshotSeen = true;
        }
        if (
          url.includes(`/api/v1/tasks/${encodeURIComponent(taskZ.id)}/events`)
        ) {
          eventsHeld = true;
          if (!ephemeralSent) {
            ephemeralSent = true;
            nodeA.sseManager.broadcast({
              type: "message_chunk",
              taskId: taskZ.id,
              text: "post-snapshot-ephemeral",
              epoch: "ep-round-trip-order",
              segmentId: 1,
              offset: 0,
              endOffset: 24,
            });
          }
          await eventsGate;
        }
        return response;
      };
      await waitUntil(() => !hasLinkedTasksClient(nodeA, "B"), 2_000);
      assert.equal(
        document.querySelector(".bash-output")?.textContent,
        "com",
        "owner result must stay missing during the outage",
      );

      // Restore B->A linked-tasks -> NO subsequent frames on Z
      fwdToA.connect("linked-tasks");
      await waitUntil(
        () => browserBWire!.isEnded() && browserA!.isEnded(),
        8_000,
        "tasks subscribers close on upstream reconnect",
      );
      await waitUntil(() => snapshotSeen && eventsHeld, 8_000);
      releaseEvents();
      await waitUntil(
        () => {
          const text = document.body.textContent;
          return (
            text.indexOf("persisted-before-ephemeral") >= 0 &&
            text.indexOf("post-snapshot-ephemeral") >
              text.indexOf("persisted-before-ephemeral")
          );
        },
        8_000,
        "DOM orders persisted recovery before the post-snapshot ephemeral",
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
        0,
      );
      assert.equal(browserA.isEnded(), true);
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
        8_000,
        "real browser recovery must repair the partial bash block without a later frame",
      );
      assert.notEqual(browserB.state.clientId, clientIdBBefore);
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
        8_000,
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
        () => browserAWire!.isEnded(),
        5_000,
        "A's tasks subscriber must reconnect when B->C recovers",
      );
      await waitUntil(
        () => document.body.textContent.includes("missed-on-C-3hop") === true,
        8_000,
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
        8_000,
        "an active three-hop feed must run another resync catch-up",
      );
      assert.notEqual(browserA.state.clientId, clientIdA);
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
    let browserBWire: SseStreamHandle | null = null;
    let ownerBrowser: Awaited<ReturnType<typeof startRealBrowser>> | null =
      null;
    let ownerWire: SseStreamHandle | null = null;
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
      browserBWire = await openSseStream(nodeB);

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
      const clientBeforeLinked = browserA.state.clientId;
      fwdAtoB.connect("linked-tasks");
      await waitUntil(() => browserAWire!.isEnded(), 3_000);
      await waitUntil(() => browserA!.state.clientId !== clientBeforeLinked);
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
      const clientBeforeTitle = browserA.state.clientId;
      const linkedResyncsBeforeRelease = countFrames(
        observerLinkedOnA,
        (f) => f.json?.type === "resync",
      );
      fwdAtoB.connect("watch");
      await waitUntil(
        () => browserA!.state.clientId !== clientBeforeTitle,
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
      dom.input.value = "@";
      commands.updateSlashMenu();
      await waitUntil(
        () => dom.slashMenu.textContent.includes("NewTitle"),
        1_000,
        "the opened task-tree menu must show the applied title",
      );
      // Verify child_title was NOT emitted as task_deleted or forwarded to linked-tasks
      assert.equal(
        countFrames(observerLinkedOnA, (f) => f.json?.type === "resync"),
        linkedResyncsBeforeRelease,
        "local link resync must NOT be sent to linked-tasks subscribers",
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
      ownerBrowser = await startRealBrowser(nodeB, childX.id);
      ownerWire = await openSseStream(nodeA);
      const ownerClientId = ownerBrowser.state.clientId;
      dom.input.value = "@";
      commands.updateSlashMenu();
      await waitUntil(() => dom.slashMenu.textContent.includes("RoundTripZ"));
      nodeA.store.archiveTask(roundTripZ.id);
      nodeA.store.unarchiveTask(roundTripZ.id);
      await waitUntil(
        () =>
          nodeB.store.getRemoteChild("A", roundTripZ.id) === undefined &&
          browserBWire!.isEnded() &&
          ownerBrowser!.state.clientId !== ownerClientId,
        3_000,
        "hub B applies child_left and closes its tasks subscriber",
      );
      assert.equal(
        countFrames(browserBWire, (f) => f.json?.type === "task_deleted"),
        0,
        "child_left must NOT be translated into task_deleted",
      );
      assert.ok(
        nodeA.store.getTask(roundTripZ.id),
        "owner Z still exists after unarchive",
      );
      assert.equal(
        countFrames(observerLinkedOnA, (f) => f.json?.type === "resync"),
        linkedResyncsBeforeRelease,
      );
      assert.equal(ownerBrowser.state.taskId, childX.id);
      assert.notEqual(ownerBrowser.state.clientId, ownerClientId);
      assert.equal(ownerWire.isEnded(), false, "owner tasks stream stays open");

      rowEl.remove();
      deepRow.remove();
    } finally {
      await browserA?.restore();
      browserAWire?.close();
      browserBWire?.close();
      ownerWire?.close();
      await ownerBrowser?.restore();
      observerLinkedOnA?.close();
      await fwdAtoB?.close();
      await nodeA.close();
      await nodeB.close();
    }
  });
});
