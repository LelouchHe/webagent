import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { LinkSyncHubConsumer, LinkSyncOwner } from "../src/host/index.ts";
import {
  SyncFeedConsumer,
  type SyncFeedEntry,
} from "../src/shared/sync/index.ts";
import { setupDOM, teardownDOM } from "./frontend-setup.ts";
import { RegressionForwarder } from "./regression/forwarder.ts";
import { createAddressingNode } from "./remote-addressing-helpers.ts";
import {
  countFrames,
  hasLinkedTasksClient,
  openSseStream,
  seedLocalTask,
  seedRemoteChildEdge,
  waitUntil,
  type SseStreamHandle,
} from "./remote-sse-helpers.ts";

describe("14a one-stream recovery acceptance (5, 6, 7, 8)", () => {
  before(() => {
    setupDOM();
  });
  after(() => {
    teardownDOM();
  });

  it("Acceptance 5: deterministic SyncFeedConsumer.resync() and resyncTaskListBaseline() coverage guarantees", async () => {
    // 5a) SyncFeedConsumer.resync() guarantees a follow-up pass after an in-flight catchUp's older frontier
    const backing: SyncFeedEntry<string>[] = [
      { pos: 1, prev: 0, data: "entry-1" },
    ];
    const applied: string[] = [];
    let appliedPos = 0;
    let activeCatchUps = 0;
    let maxParallelCatchUps = 0;
    let catchUpRuns = 0;
    let releaseFirstRead!: () => void;
    const firstReadGate = new Promise<void>((resolve) => {
      releaseFirstRead = resolve;
    });
    let watchConnected: (() => void) | undefined;

    const consumer = new SyncFeedConsumer<string>({
      liveness: "external",
      catchUpOnConnect: false,
      retryDelay: () => 50,
      port: {
        applied: () => appliedPos,
        apply: (entry, expected) => {
          assert.equal(expected, appliedPos);
          applied.push(entry.data);
          appliedPos = entry.pos;
          return true;
        },
        beforeCatchUp: () => {
          catchUpRuns += 1;
          activeCatchUps += 1;
          maxParallelCatchUps = Math.max(maxParallelCatchUps, activeCatchUps);
          const targetPos = backing.at(-1)?.pos ?? 0;
          return {
            targetPos,
            commit: () => {
              activeCatchUps -= 1;
            },
          };
        },
      },
      transport: {
        read: async (afterPos, _signal, opts) => {
          if (catchUpRuns === 1) {
            await firstReadGate;
          }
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
              { once: true },
            );
          });
        },
      },
    });
    consumer.start();
    try {
      await waitUntil(() => typeof watchConnected === "function", 1_000);
      const connected = watchConnected;
      assert.ok(connected);
      connected();

      // Start pass 1 (frontier pinned at targetPos = 1)
      const pass1 = consumer.catchUp();
      await waitUntil(() => catchUpRuns === 1, 1_000);

      // Ordinary catchUp() coalesces onto pass 1
      assert.equal(consumer.catchUp(), pass1);

      // New entry arrives on server while pass 1 is paused on old frontier
      backing.push({ pos: 2, prev: 1, data: "entry-2-after-resync" });

      // Two resync() signals arrive while pass 1 is in flight -> queued as ONE follow-up pass, NOT pass1!
      const r1 = consumer.resync();
      const r2 = consumer.resync();
      assert.notEqual(
        r1,
        pass1,
        "resync() must not await stale in-flight pass",
      );
      assert.equal(r1, r2, "queued resyncs before pass 2 starts coalesce");
      assert.equal(
        catchUpRuns,
        1,
        "pass 2 must not run in parallel with pass 1",
      );

      // Release pass 1 -> pass 2 runs sequentially with ZERO subsequent live frames and catches up entry 2
      releaseFirstRead();
      await r1;
      assert.equal(catchUpRuns, 2);
      assert.equal(maxParallelCatchUps, 1, "catch-ups never run in parallel");
      assert.deepEqual(applied, ["entry-1", "entry-2-after-resync"]);
    } finally {
      consumer.stop();
    }

    // 5b) resyncTaskListBaseline() serialized coverage guarantee
    const origFetch = globalThis.fetch;
    try {
      const {
        beginTaskTopologyGeneration,
        resetTaskTopologyForTest,
        resyncTaskListBaseline,
        taskListSource,
      } = await import("../public/js/task-topology.ts");
      resetTaskTopologyForTest();
      beginTaskTopologyGeneration();

      let listReadCalls = 0;
      let inflightReads = 0;
      let maxInflightReads = 0;
      let releaseList1!: () => void;
      const list1Gate = new Promise<void>((resolve) => {
        releaseList1 = resolve;
      });
      const serverTasks: Array<{ id: string; title: string; cwd: string }> = [
        { id: "t-1", title: "One", cwd: "/tmp" },
      ];
      globalThis.fetch = async () => {
        listReadCalls += 1;
        inflightReads += 1;
        maxInflightReads = Math.max(maxInflightReads, inflightReads);
        const snapshot = serverTasks.map((t) => ({ ...t }));
        if (listReadCalls === 1) await list1Gate;
        inflightReads -= 1;
        return new Response(JSON.stringify(snapshot), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      };

      const p1 = resyncTaskListBaseline();
      await waitUntil(() => listReadCalls === 1, 1_000);
      serverTasks.push({ id: "t-2", title: "Two", cwd: "/tmp" });
      const p2 = resyncTaskListBaseline();
      assert.notEqual(p2, p1);
      assert.equal(listReadCalls, 1, "second resync waits for first to finish");
      releaseList1();
      await p2;
      assert.equal(listReadCalls, 2);
      assert.equal(maxInflightReads, 1);
      const shown = taskListSource.read();
      assert.ok(Array.isArray(shown));
      assert.deepEqual(
        shown.map((t) => t.id),
        ["t-1", "t-2"],
      );

      // A newer ordinary list read can complete before the older resync read
      // and must still satisfy the resync overlay cutoff.
      resetTaskTopologyForTest();
      const refMarks = await import("../public/js/task-ref-marks.ts");
      refMarks.resetTaskRefMarks();
      const { loadTaskListFresh, setCurrentTask } =
        await import("../public/js/task-topology.ts");
      const refRow = document.createElement("div");
      const ref = document.createElement("span");
      ref.className = "task-ref";
      ref.textContent = "@Previous";
      refRow.appendChild(ref);
      document.body.appendChild(refRow);
      refMarks.noteTaskCreated("t-rename", "Previous");
      refMarks.registerTaskRefRow(refRow, ref, "t-rename", "Previous");

      listReadCalls = 0;
      let releaseOlder!: () => void;
      const olderGate = new Promise<void>((resolve) => {
        releaseOlder = resolve;
      });
      let title = "Previous";
      globalThis.fetch = async () => {
        listReadCalls += 1;
        const responseTasks = [{ id: "t-rename", title, cwd: "/tmp" }];
        if (listReadCalls === 1) await olderGate;
        return new Response(JSON.stringify(responseTasks), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      };
      const olderResync = resyncTaskListBaseline();
      await waitUntil(() => listReadCalls === 1, 1_000);
      setCurrentTask("t-rename");
      title = "Latest";
      await loadTaskListFresh();
      assert.match(ref.textContent, /Latest/);
      releaseOlder();
      await olderResync;

      // The list is authoritative only for its local/direct-child scope.
      // A focused deeper remote task remains known-live across resync.
      setCurrentTask("deep-remote");
      refMarks.noteTaskCreated("deep-remote", "Remote");
      const deepRow = document.createElement("div");
      const deepRef = document.createElement("span");
      deepRef.className = "task-ref";
      deepRef.textContent = "@Remote";
      deepRow.appendChild(deepRef);
      document.body.appendChild(deepRow);
      refMarks.registerTaskRefRow(deepRow, deepRef, "deep-remote", "Remote");
      globalThis.fetch = async () =>
        new Response(JSON.stringify([]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      await resyncTaskListBaseline();
      assert.equal(deepRef.getAttribute("data-ref-state"), null);

      // A cutoff from an abandoned connection must not prune a new
      // connection's lower-numbered overlays.
      const {
        beginTaskTopologyGeneration: beginGenerationForTest,
        refreshTaskListBaseline,
        resetTaskTopologyForTest: resetTopologyForTest,
      } = await import("../public/js/task-topology.ts");
      resetTopologyForTest();
      beginGenerationForTest();
      refMarks.resetTaskRefMarks();
      for (let i = 0; i < 5; i++) {
        refMarks.noteTaskCreated(`old-${i}`, `Old ${i}`);
      }
      let releaseOldGeneration!: () => void;
      const oldGenerationGate = new Promise<void>((resolve) => {
        releaseOldGeneration = resolve;
      });
      let generationRead = 0;
      globalThis.fetch = async () => {
        generationRead += 1;
        if (generationRead === 1) await oldGenerationGate;
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      };
      const abandonedResync = resyncTaskListBaseline();
      await waitUntil(() => generationRead === 1, 1_000);
      const abandonedQueuedResync = resyncTaskListBaseline();
      beginGenerationForTest();
      const newBaseline = refreshTaskListBaseline();
      await waitUntil(() => generationRead === 2, 1_000);
      refMarks.noteTaskCreated("fresh-task", "Fresh");
      const freshRow = document.createElement("div");
      const freshRef = document.createElement("span");
      freshRef.className = "task-ref";
      freshRef.textContent = "@Fresh";
      freshRow.appendChild(freshRef);
      document.body.appendChild(freshRow);
      refMarks.registerTaskRefRow(freshRow, freshRef, "fresh-task", "Fresh");
      await newBaseline;
      assert.equal(freshRef.getAttribute("data-ref-state"), null);
      releaseOldGeneration();
      await abandonedResync;
      await abandonedQueuedResync;
      assert.equal(
        generationRead,
        2,
        "an old queued resync must not start a read in the new generation",
      );
      refRow.remove();
      deepRow.remove();
      freshRow.remove();
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("Acceptance 6: round-trip delegation (A:X -> B:Y -> A:Z) outage recovery, unchanged clientId, no resync loop, bounded reconnects", async () => {
    const origFetch = globalThis.fetch;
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
    let browserB: SseStreamHandle | null = null;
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
      browserB = await openSseStream(nodeB);
      const clientIdABefore = browserA.connectedFrames[0].json!.clientId;
      const clientIdBBefore = browserB.connectedFrames[0].json!.clientId;
      const bConnectsBefore = nodeB.relayConnects.length;
      const aConnectsBefore = nodeA.relayConnects.length;

      // Break B->A linked-tasks
      fwdToA.disconnect("linked-tasks");
      await waitUntil(() => !hasLinkedTasksClient(nodeA, "B"), 2_000);

      // Write persisted event on A:Z during outage
      nodeA.store.saveEvent(
        taskZ.id,
        "assistant_message",
        { text: "missed-on-Z-during-outage" },
        { from_ref: "agent" },
      );
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(
        countFrames(browserB, (f) =>
          JSON.stringify(f.json).includes("missed-on-Z-during-outage"),
        ),
        0,
        "must not receive Z output while B->A linked-tasks is disconnected",
      );

      // Restore B->A linked-tasks -> NO subsequent frames on Z
      fwdToA.connect("linked-tasks");
      await waitUntil(
        () =>
          countFrames(
            browserB!,
            (f) => f.json?.type === "resync" && f.json.taskId === taskY.id,
          ) === 1 &&
          countFrames(
            browserA!,
            (f) => f.json?.type === "resync" && f.json.taskId === taskX.id,
          ) === 1,
        3_000,
        "expected resync on browserB (Y) and propagated resync on browserA (X)",
      );

      // Wait briefly to ensure no loop / no duplicate resyncs / no extra reconnects
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(
        countFrames(browserB, (f) => f.json?.type === "resync"),
        1,
        "round-trip resync must not loop back to B",
      );
      assert.equal(
        countFrames(
          browserB,
          (f) => f.json?.type === "resync" && f.json.taskId === unrelatedU.id,
        ),
        0,
        "unrelated local branch U receives zero resync",
      );
      assert.equal(
        countFrames(browserA, (f) => f.json?.type === "resync"),
        1,
      );
      assert.equal(browserB.isEnded(), false);
      assert.equal(browserA.isEnded(), false);
      assert.equal(browserB.connectedFrames.length, 1);
      assert.equal(browserB.connectedFrames[0].json!.clientId, clientIdBBefore);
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

      let snapshotReads = 0;
      globalThis.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        if (url.includes(`/tasks/${taskZ.id}/snapshot`)) snapshotReads += 1;
        if (url.startsWith("http")) return origFetch(input, init);
        const headers = new Headers(init?.headers);
        headers.set("Authorization", `Bearer ${nodeB.userToken}`);
        return origFetch(`${nodeB.origin}${url}`, { ...init, headers });
      };
      const { state } = await import("../public/js/state.ts");
      const connection = await import("../public/js/connection.ts");
      state.taskId = taskZ.id;
      state.lastEventSeq = 0;
      connection.focusTask(taskZ.id);
      await new Promise((resolve) => setImmediate(resolve));
      connection.handleControlEvent({
        type: "resync",
        taskId: taskY.id,
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(
        snapshotReads,
        0,
        "pre-focus resync must not start a snapshot read",
      );
      assert.equal(
        state.lastEventSeq,
        0,
        "resync must wait for the focus acknowledgement before reading",
      );
      connection.handleHubFocusAck({
        type: "focus_ack",
        taskId: taskZ.id,
        gen: connection.currentFocusGenForTest(),
        sseConnected: true,
        clientId: "cl-test-recovery",
      });
      await waitUntil(
        () =>
          document.body.textContent.includes("missed-on-Z-during-outage") ===
          true,
        3_000,
        "browser recovery must render the missed entry without a later task frame",
      );
      nodeA.store.saveEvent(
        taskZ.id,
        "assistant_message",
        { text: "second-after-focus" },
        { from_ref: "agent" },
      );
      connection.handleControlEvent({ type: "resync", taskId: taskY.id });
      await waitUntil(
        () => document.body.textContent.includes("second-after-focus"),
        3_000,
        "an active-gate resync must run another catch-up",
      );
    } finally {
      globalThis.fetch = origFetch;
      browserA?.close();
      browserB?.close();
      await fwdToA?.close();
      await nodeA.close();
      await nodeB.close();
    }
  });

  it("Acceptance 7: three independent instances (A -> B -> C) live output + B->C break & resync recovery on A", async () => {
    const origFetch = globalThis.fetch;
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
    let browserA: SseStreamHandle | null = null;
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

      browserA = await openSseStream(nodeA);
      const clientIdA = browserA.connectedFrames[0].json!.clientId;

      // Live output from C appears in A's browser
      nodeC.sseManager.broadcast({
        type: "message_chunk",
        taskId: taskW.id,
        text: "live-from-C",
      });
      await waitUntil(
        () =>
          countFrames(browserA!, (f) => f.json?.text === "live-from-C") === 1,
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
            browserA!,
            (f) =>
              f.json?.type === "resync" &&
              f.json.taskId === nodeA.store.rootTaskId,
          ) === 1,
        3_000,
        "A's browser must receive propagated resync when B->C recovers",
      );
      assert.equal(browserA.isEnded(), false);
      assert.equal(browserA.connectedFrames[0].json!.clientId, clientIdA);

      let snapshotReads = 0;
      globalThis.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        if (url.includes(`/tasks/${taskW.id}/snapshot`)) snapshotReads += 1;
        if (url.startsWith("http")) return origFetch(input, init);
        const headers = new Headers(init?.headers);
        headers.set("Authorization", `Bearer ${nodeA.userToken}`);
        return origFetch(`${nodeA.origin}${url}`, { ...init, headers });
      };
      const { state } = await import("../public/js/state.ts");
      const connection = await import("../public/js/connection.ts");
      state.taskId = taskW.id;
      state.lastEventSeq = 0;
      connection.focusTask(taskW.id);
      await new Promise((resolve) => setImmediate(resolve));
      connection.handleControlEvent({
        type: "resync",
        taskId: nodeA.store.rootTaskId,
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(
        snapshotReads,
        0,
        "pre-focus three-hop resync must not start a snapshot read",
      );
      assert.equal(
        state.lastEventSeq,
        0,
        "resync must wait for the three-hop focus acknowledgement",
      );
      connection.handleHubFocusAck({
        type: "focus_ack",
        taskId: taskW.id,
        gen: connection.currentFocusGenForTest(),
        sseConnected: true,
        clientId: "cl-test-recovery",
      });
      await waitUntil(
        () => state.lastEventSeq > 0,
        3_000,
        "browser feed consumer must apply the recovered C entry",
      );
      await waitUntil(
        () => document.body.textContent.includes("missed-on-C-3hop") === true,
        3_000,
        "A's browser recovery must render C's missed entry without a later frame",
      );
      nodeC.store.saveEvent(
        taskW.id,
        "assistant_message",
        { text: "second-three-hop" },
        { from_ref: "agent" },
      );
      connection.handleControlEvent({
        type: "resync",
        taskId: nodeA.store.rootTaskId,
      });
      await waitUntil(
        () => document.body.textContent.includes("second-three-hop"),
        3_000,
        "an active three-hop feed must run another resync catch-up",
      );
    } finally {
      globalThis.fetch = origFetch;
      browserA?.close();
      await fwdBtoC?.close();
      await nodeA.close();
      await nodeB.close();
      await nodeC.close();
    }
  });

  it("Acceptance 8: outage child_title updates browser task tree, switcher, and rendered @ refs; unarchive child_left emits local resync only without kicking owner", async () => {
    const origFetch = globalThis.fetch;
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
    let linkConsumerA: LinkSyncHubConsumer | null = null;
    let browserA: SseStreamHandle | null = null;
    let browserB: SseStreamHandle | null = null;
    let observerLinkedOnA: SseStreamHandle | null = null;
    try {
      // Enable real LinkSyncOwner on B by adding a linkSyncOwner route?
      // Create bare HTTP link sync server? Wait: createAddressingNode wires standard routes without linkSyncOwner —
      // let's check if nodeB has linkSyncOwner or wire a real LinkSyncOwner on nodeB!
      // Instead, spin up B's LinkSyncOwner directly through nodeA's consumer + forwarder:
      fwdAtoB = await RegressionForwarder.start(nodeB.origin, {
        post: "/api/v1/link/entries",
        watch: "/api/v1/events/stream?source=link",
      });
      const tokenAonB = await nodeB.mintPeerToken("A");
      const tokenPeerOnA = await nodeA.mintPeerToken("observer-peer");

      // Attach a real LinkSyncOwner to nodeB's request interceptor for source=link so we run the FULL real wire path!
      const ownerLinkB = new LinkSyncOwner(nodeB.store);
      nodeB.store.onOutboxCommitted((entries) => {
        for (const e of entries) {
          if (e.remote_role === "parent") ownerLinkB.publish(e.entry_id);
        }
      });
      nodeB.setRequestInterceptor(async (req, res, next) => {
        const parsed = new URL(req.url ?? "/", nodeB.origin);
        if (
          req.method === "GET" &&
          parsed.pathname === "/api/v1/events/stream" &&
          parsed.searchParams.get("source") === "link"
        ) {
          const afterPos = Number(parsed.searchParams.get("after") ?? "0");
          res.writeHead(200, {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            Connection: "keep-alive",
          });
          res.write("event: connected\ndata: {}\n\n");
          const unsub = ownerLinkB.watch("A", afterPos, {
            entry: (frame) => {
              if (res.writableEnded) throw new Error("closed");
              res.write(
                `event: entry\nid: ${frame.pos}\ndata: ${JSON.stringify(frame)}\n\n`,
              );
            },
            closed: () => {
              try {
                res.end();
              } catch {
                /* ignore */
              }
            },
          });
          res.on("close", unsub);
          return;
        }
        await next();
      });

      await nodeA.wirePeers([
        {
          alias: "B",
          target: { ...nodeB, origin: fwdAtoB.origin },
          token: tokenAonB,
        },
      ]);
      await waitUntil(() => hasLinkedTasksClient(nodeB, "A"), 3_000);

      // Start real LinkSyncHubConsumer on A wired with resyncLocalTasks -> nodeA.sseManager.emitLocalResync
      const connAtoB = new (
        await import("../src/host/index.ts")
      ).HostConnection({ url: fwdAtoB.origin, token: tokenAonB });
      linkConsumerA = new LinkSyncHubConsumer({
        host: "B",
        store: nodeA.store,
        transport: connAtoB.feedTransport(),
        retryDelay: () => 40,
        effects: {
          resyncLocalTasks: (taskId) => {
            nodeA.sseManager.emitLocalResync(taskId);
          },
        },
      });
      linkConsumerA.start();

      const parentP = seedLocalTask(
        nodeA,
        "p-list-facts",
        nodeA.store.rootTaskId,
        "ParentP",
      );
      const observerRoot = nodeA.store.createExternalParentTask({
        id: "observer-root-list-facts",
        cwd: nodeA.dir,
        source: "host",
        agentId: "mock",
        agentSessionId: "s-observer-root-list-facts",
        externalParentId: "observer-parent",
        remoteHost: "observer-peer",
        title: "ObserverRoot",
        creationAnchor: {},
      });
      const childX = seedRemoteChildEdge({
        hub: nodeA,
        owner: nodeB,
        hostAlias: "B",
        hubAliasOnOwner: "A",
        localParentId: parentP.id,
        remoteTaskId: "x-list-facts",
        title: "OldName",
      });
      const childForObserver = seedRemoteChildEdge({
        hub: nodeA,
        owner: nodeB,
        hostAlias: "B",
        hubAliasOnOwner: "A",
        localParentId: observerRoot.id,
        remoteTaskId: "observer-child-list-facts",
        title: "ObserverOld",
      });

      browserA = await openSseStream(nodeA);
      browserB = await openSseStream(nodeB);
      observerLinkedOnA = await openSseStream(nodeA, {
        token: tokenPeerOnA,
        source: "linked-tasks",
      });

      // Set up real browser task-topology + taskTreeSource + rendered @OldName ref against nodeA
      globalThis.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        if (url.startsWith("http")) return origFetch(input, init);
        const headers = new Headers(init?.headers);
        headers.set("Authorization", `Bearer ${nodeA.userToken}`);
        return origFetch(`${nodeA.origin}${url}`, { ...init, headers });
      };

      const topology = await import("../public/js/task-topology.ts");
      const connection = await import("../public/js/connection.ts");
      const refMarks = await import("../public/js/task-ref-marks.ts");
      topology.resetTaskTopologyForTest();
      topology.beginTaskTopologyGeneration();

      let treeUpdates = 0;
      const unwatchTree = topology.taskTreeSource.watch(() => {
        treeUpdates += 1;
      });
      await topology.refreshTaskListBaseline();

      // Simulate X having been created/seen on this open connection, and render an @OldName ref in the DOM
      refMarks.noteTaskCreated(childX.id, "OldName");
      const rowEl = document.createElement("div");
      const refEl = document.createElement("span");
      refEl.className = "task-ref";
      refEl.textContent = "@OldName";
      rowEl.appendChild(refEl);
      document.body.appendChild(rowEl);
      refMarks.registerTaskRefRow(rowEl, refEl, childX.id, "OldName");

      const initialTree = topology.taskTreeSource.read();
      assert.ok(typeof initialTree === "object" && "remote" in initialTree);
      assert.equal(
        initialTree.remote.find((r) => r.id === childX.id)?.title,
        "OldName",
      );

      // 1) Break A->B linked-tasks AND pause A->B link replay
      fwdAtoB.disconnect("linked-tasks");
      fwdAtoB.disconnect("watch");
      await waitUntil(() => !hasLinkedTasksClient(nodeB, "A"), 2_000);

      // 2) Rename remote child X on B during outage (enqueues child_title in B's outbox)
      nodeB.store.updateTaskTitle(childX.id, "NewTitle");
      nodeB.store.updateTaskTitle(childForObserver.id, "ObserverNew");

      // 3) Restore linked-tasks FIRST while link is still paused
      const resyncsBeforeLink = countFrames(
        browserA,
        (f) => f.json?.type === "resync" && f.json.taskId === parentP.id,
      );
      fwdAtoB.connect("linked-tasks");
      await waitUntil(
        () =>
          countFrames(
            browserA!,
            (f) => f.json?.type === "resync" && f.json.taskId === parentP.id,
          ) > resyncsBeforeLink,
        3_000,
      );
      // Browser handles resync from linked-tasks reconnect -> still OldName (link still paused)
      connection.handleControlEvent({ type: "resync", taskId: parentP.id });
      await waitUntil(
        () =>
          (
            topology.taskTreeSource.read() as {
              remote?: Array<{ id: string; title: string | null }>;
            }
          ).remote?.find((task) => task.id === childX.id)?.title === "OldName",
        1_000,
      );
      const midTree = topology.taskTreeSource.read();
      assert.ok(typeof midTree === "object" && "remote" in midTree);
      assert.equal(
        midTree.remote.find((r) => r.id === childX.id)?.title,
        "OldName",
      );

      // 4) Release link -> A applies child_title -> emits local resync{taskId: parentP.id} ONLY to tasks
      const resyncsBeforeRelease = countFrames(
        browserA,
        (f) => f.json?.type === "resync" && f.json.taskId === parentP.id,
      );
      const linkedResyncsBeforeRelease = countFrames(
        observerLinkedOnA,
        (f) => f.json?.type === "resync",
      );
      const treeUpdatesBefore = treeUpdates;
      fwdAtoB.connect("watch");
      await waitUntil(
        () =>
          countFrames(
            browserA!,
            (f) => f.json?.type === "resync" && f.json.taskId === parentP.id,
          ) > resyncsBeforeRelease,
        3_000,
        "hub A must emit local resync on child_title apply",
      );
      // Browser handles resync (zero subsequent task frames from X!)
      connection.handleControlEvent({ type: "resync", taskId: parentP.id });
      await waitUntil(
        () =>
          (
            topology.taskTreeSource.read() as {
              remote?: Array<{ id: string; title: string | null }>;
            }
          ).remote?.find((task) => task.id === childX.id)?.title === "NewTitle",
        1_000,
      );

      const updatedTree = topology.taskTreeSource.read();
      assert.ok(typeof updatedTree === "object" && "remote" in updatedTree);
      assert.equal(
        updatedTree.remote.find((r) => r.id === childX.id)?.title,
        "NewTitle",
        "task tree and switcher source must show new title without reopening",
      );
      assert.ok(treeUpdates > treeUpdatesBefore);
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
        browserA,
        (f) => f.json?.type === "resync" && f.json.taskId === parentP.id,
      );
      nodeB.store.archiveTask(childX.id);
      nodeB.store.unarchiveTask(childX.id);
      await waitUntil(
        () =>
          countFrames(
            browserA!,
            (f) => f.json?.type === "resync" && f.json.taskId === parentP.id,
          ) > resyncsBeforeUnarchive,
        3_000,
        "hub A must emit local resync on child_left apply",
      );
      connection.handleControlEvent({ type: "resync", taskId: parentP.id });
      await waitUntil(
        () =>
          !(
            topology.taskTreeSource.read() as {
              remote?: Array<{ id: string }>;
            }
          ).remote?.some((task) => task.id === childX.id),
        1_000,
      );
      const afterLeftTree = topology.taskTreeSource.read();
      assert.ok(typeof afterLeftTree === "object" && "remote" in afterLeftTree);
      assert.equal(
        afterLeftTree.remote.some((r) => r.id === childX.id),
        false,
        "remote child placeholder removed from A's task list after child_left",
      );
      assert.equal(
        countFrames(
          browserA,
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
        countFrames(
          browserB,
          (f) => f.json?.type === "task_deleted" && f.json.taskId === childX.id,
        ),
        0,
        "owner browser must not receive task_deleted when unarchiving",
      );
      assert.equal(browserB.isEnded(), false);
      assert.equal(
        countFrames(observerLinkedOnA, (f) => f.json?.type === "resync"),
        linkedResyncsBeforeRelease,
      );

      unwatchTree();
      rowEl.remove();
    } finally {
      globalThis.fetch = origFetch;
      linkConsumerA?.stop();
      browserA?.close();
      browserB?.close();
      observerLinkedOnA?.close();
      await fwdAtoB?.close();
      await nodeA.close();
      await nodeB.close();
    }
  });
});
