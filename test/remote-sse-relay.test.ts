import assert from "node:assert/strict";
import http from "node:http";
import { describe, it } from "node:test";
import {
  consumeBrowserSseStream,
  HostRegistry,
  RemoteSseRelay,
  type HostUnreachableReason,
} from "../src/host/index.ts";
import {
  apiRequest,
  createAddressingNode,
  type AddressingNode,
} from "./remote-addressing-helpers.ts";

function seedLocalTask(
  node: AddressingNode,
  id: string,
  parentId: string,
  title: string,
): { id: string } {
  node.store.createTask(id, node.dir, "user", "mock", id, parentId, { title });
  return { id };
}

function seedRemoteChildEdge(input: {
  hub: AddressingNode;
  owner: AddressingNode;
  hostAlias: string;
  hubAliasOnOwner: string;
  localParentId: string;
  remoteTaskId: string;
  title: string;
}): { id: string } {
  const created = input.owner.store.createDeferredRemoteTask({
    id: input.remoteTaskId,
    cwd: input.owner.dir,
    source: "host",
    agentId: "mock",
    externalParentId: input.localParentId,
    remoteHost: input.hubAliasOnOwner,
    title: input.title,
    creationAnchor: {},
  });
  input.hub.store.recordRemoteChild(
    input.localParentId,
    created.id,
    input.hostAlias,
    {
      fromRef: "system",
      data: {
        kind: "task_created",
        taskId: created.id,
        taskTitle: input.title,
        host: input.hostAlias,
      },
    },
  );
  return { id: created.id };
}

async function httpJson(
  origin: string,
  path: string,
  opts?: { method?: string; token?: string; body?: unknown },
): Promise<{ status: number; json: unknown }> {
  const resp = await apiRequest(origin, opts?.method ?? "GET", path, {
    token: opts?.token,
    body: opts?.body,
  });
  return { status: resp.status, json: resp.body };
}

interface CapturedFrame {
  readonly raw: string;
  readonly event?: string;
  readonly json: Record<string, unknown> | null;
}

interface SseStreamHandle {
  readonly frames: CapturedFrame[];
  readonly connectedFrames: CapturedFrame[];
  readonly heartbeats: number[];
  readonly ended: Promise<void>;
  isEnded(): boolean;
  close(): void;
}

async function mintTicket(
  node: AddressingNode,
  token = node.userToken,
): Promise<string> {
  const resp = await httpJson(node.origin, "/api/v1/sse-ticket", {
    method: "POST",
    token,
  });
  assert.equal(
    resp.status,
    200,
    `expected 200 from sse-ticket, got ${resp.status}`,
  );
  return (resp.json as { ticket: string }).ticket;
}

async function openSseStream(
  node: AddressingNode,
  options?: {
    token?: string;
    scopeTaskId?: string;
  },
): Promise<SseStreamHandle> {
  const ticket = await mintTicket(node, options?.token ?? node.userToken);
  const frames: CapturedFrame[] = [];
  const connectedFrames: CapturedFrame[] = [];
  const heartbeats: number[] = [];
  let endedFlag = false;
  let resolveConnected!: () => void;
  let rejectConnected!: (err: unknown) => void;
  const connectedPromise = new Promise<void>((res, rej) => {
    resolveConnected = res;
    rejectConnected = rej;
  });
  let resolveEnded!: () => void;
  const ended = new Promise<void>((res) => {
    resolveEnded = res;
  });

  const req = http.request(
    {
      hostname: "127.0.0.1",
      port: node.port,
      path: `/api/v1/events/stream?ticket=${encodeURIComponent(ticket)}`,
      method: "GET",
      headers: options?.scopeTaskId
        ? { "X-WebAgent-Parents": options.scopeTaskId }
        : {},
    },
    (res) => {
      if (res.statusCode !== 200) {
        rejectConnected(new Error(`SSE status ${res.statusCode}`));
        endedFlag = true;
        resolveEnded();
        return;
      }
      let buffer = "";
      res.on("data", (chunk: Buffer) => {
        buffer += chunk.toString("utf8");
        let idx = buffer.indexOf("\n\n");
        while (idx !== -1) {
          const body = buffer.slice(0, idx);
          const raw = buffer.slice(0, idx + 2);
          buffer = buffer.slice(idx + 2);
          const lines = body.split(/\r?\n/);
          const eventLine = lines.find((l) => l.startsWith("event:"));
          const eventName = eventLine?.slice(6).trim();
          const dataText = lines
            .filter((l) => l.startsWith("data:"))
            .map((l) => (l.startsWith("data: ") ? l.slice(6) : l.slice(5)))
            .join("\n");
          let parsed: Record<string, unknown> | null = null;
          if (dataText) {
            try {
              parsed = JSON.parse(dataText) as Record<string, unknown>;
            } catch {
              parsed = null;
            }
          }
          const frame: CapturedFrame = {
            raw,
            ...(eventName ? { event: eventName } : {}),
            json: parsed,
          };
          if (eventName === "heartbeat") {
            heartbeats.push(Date.now());
          } else if (
            parsed?.type === "connected" &&
            typeof parsed.clientId === "string" &&
            !("agent" in parsed)
          ) {
            connectedFrames.push(frame);
            resolveConnected();
          } else {
            frames.push(frame);
          }
          idx = buffer.indexOf("\n\n");
        }
      });
      res.on("end", () => {
        endedFlag = true;
        resolveEnded();
      });
      res.on("close", () => {
        endedFlag = true;
        resolveEnded();
      });
      res.on("error", () => {
        endedFlag = true;
        resolveEnded();
      });
    },
  );
  req.on("error", (err) => {
    rejectConnected(err);
    endedFlag = true;
    resolveEnded();
  });
  req.end();

  await connectedPromise;
  return {
    frames,
    connectedFrames,
    heartbeats,
    ended,
    isEnded: () => endedFlag,
    close: () => {
      req.destroy();
    },
  };
}

async function waitUntil(
  predicate: () => boolean,
  timeoutMs = 3_000,
  message = "timed out waiting for condition",
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.ok(predicate(), message);
}

async function waitForEnded(
  stream: SseStreamHandle,
  timeoutMs = 2_000,
  message = "timed out waiting for SSE stream to disconnect",
): Promise<void> {
  await waitUntil(() => stream.isEnded(), timeoutMs, message);
}

function countFrames(
  stream: SseStreamHandle,
  predicate: (f: CapturedFrame) => boolean,
): number {
  return stream.frames.filter(predicate).length;
}

function hasScopedClient(node: AddressingNode, scopeTaskId: string): boolean {
  for (const client of node.sseManager.clients.values()) {
    if (client.scopeTaskId === scopeTaskId) return true;
  }
  return false;
}

describe("PR ③: SSE relay by child edge, admission, recovery, and detail children", () => {
  describe("delivery matrix", () => {
    it("delivers persisted and ephemeral frames exactly once per entitled stream across two opposite edges (A <-> B) and excludes out-of-subtree and instance frames", async () => {
      const nodeA = await createAddressingNode({
        name: "A",
        enableSseRelay: true,
      });
      const nodeB = await createAddressingNode({
        name: "B",
        enableSseRelay: true,
      });
      let browserA: SseStreamHandle | null = null;
      let browserB: SseStreamHandle | null = null;
      try {
        await nodeA.wirePeers([{ alias: "B", target: nodeB }]);
        await nodeB.wirePeers([{ alias: "A", target: nodeA }]);

        // Local parent tasks on A and B, plus unrelated local sibling tasks
        const pA = seedLocalTask(nodeA, "pA", nodeA.store.rootTaskId, "P_A");
        const outA = seedLocalTask(
          nodeA,
          "outA",
          nodeA.store.rootTaskId,
          "Out_A",
        );
        const pB = seedLocalTask(nodeB, "pB", nodeB.store.rootTaskId, "P_B");
        const outB = seedLocalTask(
          nodeB,
          "outB",
          nodeB.store.rootTaskId,
          "Out_B",
        );

        // Two opposite edges: P_A@A -> R_B@B, and P_B@B -> R_A@A
        const rB = seedRemoteChildEdge({
          hub: nodeA,
          owner: nodeB,
          hostAlias: "B",
          hubAliasOnOwner: "A",
          localParentId: pA.id,
          remoteTaskId: "rB",
          title: "R_B",
        });
        const rA = seedRemoteChildEdge({
          hub: nodeB,
          owner: nodeA,
          hostAlias: "A",
          hubAliasOnOwner: "B",
          localParentId: pB.id,
          remoteTaskId: "rA",
          title: "R_A",
        });

        // Descendant under R_B on B
        const dB = seedLocalTask(nodeB, "dB", rB.id, "D_B");

        // Wait for both opposite upstreams to connect BEFORE opening browsers
        await waitUntil(
          () => hasScopedClient(nodeB, rB.id) && hasScopedClient(nodeA, rA.id),
          3_000,
          "expected both opposite edge upstreams to connect",
        );

        browserA = await openSseStream(nodeA);
        browserB = await openSseStream(nodeB);

        // 1) Persisted + ephemeral frames on R_B@B and its child D_B@B
        nodeB.store.saveEvent(
          rB.id,
          "assistant_message",
          { text: "persisted-rB" },
          { from_ref: "agent" },
        );
        nodeB.sseManager.stageToolCallRawOutput(rB.id, "tc-rB", {
          raw: "secret-rB",
        });
        nodeB.store.saveEvent(
          rB.id,
          "tool_call_update",
          { id: "tc-rB", status: "completed" },
          { from_ref: "agent" },
        );
        nodeB.sseManager.broadcast({
          type: "message_chunk",
          taskId: rB.id,
          text: "ephemeral-rB",
        });
        nodeB.sseManager.broadcast({
          type: "message_chunk",
          taskId: dB.id,
          text: "ephemeral-dB",
        });

        // 2) Persisted + ephemeral frames on R_A@A
        nodeA.store.saveEvent(
          rA.id,
          "assistant_message",
          { text: "persisted-rA" },
          { from_ref: "agent" },
        );
        nodeA.sseManager.broadcast({
          type: "message_chunk",
          taskId: rA.id,
          text: "ephemeral-rA",
        });

        // 3) Out-of-subtree local frames + staged tool_call_raw_output + instance frames on both A and B
        nodeB.sseManager.stageToolCallRawOutput(outB.id, "tc-outB", {
          raw: "out-B",
        });
        nodeB.store.saveEvent(
          outB.id,
          "tool_call_update",
          { id: "tc-outB", status: "completed" },
          { from_ref: "agent" },
        );
        nodeB.sseManager.broadcast({
          type: "message_chunk",
          taskId: outB.id,
          text: "ephemeral-outB",
        });
        nodeB.sseManager.broadcast({
          type: "inbox_count_changed",
          pendingCount: 99,
        });
        nodeB.sseManager.broadcast({
          type: "agent_reloading",
          agentId: "mock",
        });

        nodeA.store.saveEvent(
          outA.id,
          "assistant_message",
          { text: "persisted-outA" },
          { from_ref: "agent" },
        );
        nodeA.sseManager.broadcast({
          type: "message_chunk",
          taskId: outA.id,
          text: "ephemeral-outA",
        });
        nodeA.sseManager.broadcast({
          type: "inbox_count_changed",
          pendingCount: 77,
        });

        // Wait for relayed frames to arrive on both browsers
        await waitUntil(
          () =>
            countFrames(
              browserA!,
              (f) =>
                f.json?.type === "message_chunk" && f.json.taskId === dB.id,
            ) === 1 &&
            countFrames(
              browserB!,
              (f) =>
                f.json?.type === "message_chunk" && f.json.taskId === rA.id,
            ) === 1,
          3_000,
          "expected relayed frames on both opposite browsers",
        );
        // Let any stray duplicate/loop frames flush if broken
        await new Promise((r) => setTimeout(r, 80));

        // Expected delivery matrix for browserA:
        assert.equal(
          countFrames(
            browserA,
            (f) =>
              f.json?.feed === rB.id &&
              (f.json.data as { type?: string }).type === "assistant_message",
          ),
          1,
          "browserA gets persisted R_B once",
        );
        assert.equal(
          countFrames(
            browserA,
            (f) =>
              f.json?.type === "tool_call_raw_output" &&
              f.json.taskId === rB.id,
          ),
          1,
          "browserA gets tool_call_raw_output companion for R_B once",
        );
        assert.equal(
          countFrames(
            browserA,
            (f) => f.json?.type === "message_chunk" && f.json.taskId === rB.id,
          ),
          1,
          "browserA gets ephemeral R_B once",
        );
        assert.equal(
          countFrames(
            browserA,
            (f) => f.json?.type === "message_chunk" && f.json.taskId === dB.id,
          ),
          1,
          "browserA gets ephemeral D_B (child of R_B) once",
        );
        assert.equal(
          countFrames(browserA, (f) => f.json?.feed === rA.id),
          1,
          "browserA gets local persisted R_A once",
        );
        assert.equal(
          countFrames(
            browserA,
            (f) => f.json?.type === "message_chunk" && f.json.taskId === rA.id,
          ),
          1,
          "browserA gets local ephemeral R_A once",
        );
        assert.equal(
          countFrames(
            browserA,
            (f) => f.json?.feed === outB.id || f.json?.taskId === outB.id,
          ),
          0,
          "browserA gets ZERO frames from out-of-subtree outB (including tool_call_raw_output)",
        );
        assert.equal(
          countFrames(
            browserA,
            (f) =>
              f.json?.type === "inbox_count_changed" &&
              f.json.pendingCount === 99,
          ),
          0,
          "browserA gets ZERO instance frames from B",
        );
        assert.equal(
          countFrames(browserA, (f) => f.json?.type === "agent_reloading"),
          0,
          "browserA gets ZERO agent_reloading instance frames from B",
        );
        assert.equal(
          countFrames(
            browserA,
            (f) =>
              f.json?.type === "inbox_count_changed" &&
              f.json.pendingCount === 77,
          ),
          1,
          "browserA still receives A's own local instance frame once",
        );

        // Expected delivery matrix for browserB:
        assert.equal(
          countFrames(browserB, (f) => f.json?.feed === rA.id),
          1,
          "browserB gets relayed persisted R_A once",
        );
        assert.equal(
          countFrames(
            browserB,
            (f) => f.json?.type === "message_chunk" && f.json.taskId === rA.id,
          ),
          1,
          "browserB gets relayed ephemeral R_A once",
        );
        assert.equal(
          countFrames(
            browserB,
            (f) => f.json?.type === "message_chunk" && f.json.taskId === rB.id,
          ),
          1,
          "browserB gets local ephemeral R_B once (no echo loop from A)",
        );
        assert.equal(
          countFrames(
            browserB,
            (f) => f.json?.feed === outA.id || f.json?.taskId === outA.id,
          ),
          0,
          "browserB gets ZERO frames from out-of-subtree outA",
        );
        assert.equal(
          countFrames(
            browserB,
            (f) =>
              f.json?.type === "inbox_count_changed" &&
              f.json.pendingCount === 77,
          ),
          0,
          "browserB gets ZERO instance frames from A",
        );

        // Neither browser ever receives upstream handshake or upstream heartbeats
        assert.equal(browserA.connectedFrames.length, 1);
        assert.equal(browserB.connectedFrames.length, 1);
      } finally {
        browserA?.close();
        browserB?.close();
        await nodeA.close();
        await nodeB.close();
      }
    });

    it("relays chain hub -> owner -> owner2 byte-identically and scopes out unrelated owner2 tasks", async () => {
      const hub = await createAddressingNode({
        name: "hub",
        enableSseRelay: true,
      });
      const owner = await createAddressingNode({
        name: "owner",
        enableSseRelay: true,
      });
      const owner2 = await createAddressingNode({
        name: "owner2",
        enableSseRelay: true,
      });
      let hubBrowser: SseStreamHandle | null = null;
      let ownerBrowser: SseStreamHandle | null = null;
      let owner2Browser: SseStreamHandle | null = null;
      try {
        await hub.wirePeers([{ alias: "owner", target: owner }]);
        await owner.wirePeers([{ alias: "owner2", target: owner2 }]);

        const r1 = seedRemoteChildEdge({
          hub,
          owner,
          hostAlias: "owner",
          hubAliasOnOwner: "hub",
          localParentId: hub.store.rootTaskId,
          remoteTaskId: "r1",
          title: "R1",
        });
        const r2 = seedRemoteChildEdge({
          hub: owner,
          owner: owner2,
          hostAlias: "owner2",
          hubAliasOnOwner: "owner",
          localParentId: r1.id,
          remoteTaskId: "r2",
          title: "R2",
        });
        const d2 = seedLocalTask(owner2, "d2", r2.id, "D2");
        const other2 = seedLocalTask(
          owner2,
          "other2",
          owner2.store.rootTaskId,
          "Other2",
        );

        await waitUntil(
          () => hasScopedClient(owner, r1.id) && hasScopedClient(owner2, r2.id),
          3_000,
          "expected chain upstreams hub->owner and owner->owner2 to connect",
        );

        hubBrowser = await openSseStream(hub);
        ownerBrowser = await openSseStream(owner);
        owner2Browser = await openSseStream(owner2);

        owner2.store.saveEvent(
          r2.id,
          "assistant_message",
          { text: "chain-persisted" },
          { from_ref: "agent" },
        );
        owner2.sseManager.broadcast({
          type: "message_chunk",
          taskId: d2.id,
          text: "chain-ephemeral",
        });
        owner2.store.saveEvent(
          other2.id,
          "assistant_message",
          { text: "out-of-scope-owner2" },
          { from_ref: "agent" },
        );
        owner2.sseManager.broadcast({
          type: "message_chunk",
          taskId: other2.id,
          text: "out-of-scope-chunk",
        });

        await waitUntil(
          () =>
            countFrames(hubBrowser!, (f) => f.json?.feed === r2.id) === 1 &&
            countFrames(
              hubBrowser!,
              (f) =>
                f.json?.type === "message_chunk" && f.json.taskId === d2.id,
            ) === 1,
          3_000,
          "expected hub browser to receive chain frames from owner2",
        );
        await new Promise((r) => setTimeout(r, 80));

        // Exact delivery counts across all three nodes
        assert.equal(
          countFrames(hubBrowser, (f) => f.json?.feed === r2.id),
          1,
        );
        assert.equal(
          countFrames(
            hubBrowser,
            (f) => f.json?.type === "message_chunk" && f.json.taskId === d2.id,
          ),
          1,
        );
        assert.equal(
          countFrames(ownerBrowser, (f) => f.json?.feed === r2.id),
          1,
        );
        assert.equal(
          countFrames(owner2Browser, (f) => f.json?.feed === r2.id),
          1,
        );

        // Byte-identical raw relay across two hops!
        const owner2Raw = owner2Browser.frames.find(
          (f) => f.json?.feed === r2.id,
        )?.raw;
        const ownerRaw = ownerBrowser.frames.find(
          (f) => f.json?.feed === r2.id,
        )?.raw;
        const hubRaw = hubBrowser.frames.find(
          (f) => f.json?.feed === r2.id,
        )?.raw;
        assert.ok(owner2Raw);
        assert.equal(ownerRaw, owner2Raw, "owner relays frame byte-identical");
        assert.equal(
          hubRaw,
          owner2Raw,
          "hub relays chain frame byte-identical",
        );

        // Out-of-subtree owner2 task reaches owner2 only, zero on owner and hub
        assert.equal(
          countFrames(owner2Browser, (f) => f.json?.feed === other2.id),
          1,
        );
        assert.equal(
          countFrames(
            ownerBrowser,
            (f) => f.json?.feed === other2.id || f.json?.taskId === other2.id,
          ),
          0,
        );
        assert.equal(
          countFrames(
            hubBrowser,
            (f) => f.json?.feed === other2.id || f.json?.taskId === other2.id,
          ),
          0,
        );
      } finally {
        hubBrowser?.close();
        ownerBrowser?.close();
        owner2Browser?.close();
        await hub.close();
        await owner.close();
        await owner2.close();
      }
    });
  });

  describe("admission and framing", () => {
    it("enforces ticket-only auth, 400 malformed scope, 404 unknown/tombstoned scope, and verifies hub uses ticket flow", async () => {
      const hub = await createAddressingNode({
        name: "hub",
        enableSseRelay: true,
      });
      const owner = await createAddressingNode({
        name: "owner",
        enableSseRelay: true,
      });
      try {
        // 1) Bearer-only on /api/v1/events/stream without ticket is rejected with 401
        const bearerOnly = await httpJson(
          owner.origin,
          "/api/v1/events/stream",
          {
            method: "GET",
            token: owner.userToken,
          },
        );
        assert.equal(bearerOnly.status, 401);

        // 2) Malformed X-WebAgent-Parents -> 400 (whitespace, comma, empty)
        for (const badHeader of ["", "a b", "a,b"]) {
          const ticket = await mintTicket(owner);
          const resp = await fetch(
            `${owner.origin}/api/v1/events/stream?ticket=${encodeURIComponent(ticket)}`,
            { headers: { "X-WebAgent-Parents": badHeader } },
          );
          assert.equal(
            resp.status,
            400,
            `expected 400 for malformed scope ${JSON.stringify(badHeader)}`,
          );
        }

        // 3) Unknown scope -> 404 task_not_routed (never falls back to unscoped)
        {
          const ticket = await mintTicket(owner);
          const resp = await fetch(
            `${owner.origin}/api/v1/events/stream?ticket=${encodeURIComponent(ticket)}`,
            { headers: { "X-WebAgent-Parents": "nonexistent-task" } },
          );
          assert.equal(resp.status, 404);
          const body = (await resp.json()) as { code?: string };
          assert.equal(body.code, "task_not_routed");
        }

        // 4) Soft-deleted (tombstoned) task -> 404 task_not_routed
        const doomed = seedLocalTask(
          owner,
          "tombstone-target",
          owner.store.rootTaskId,
          "Doomed",
        );
        owner.store.insertSharePreview({
          token: "share-token-0123456789ab",
          taskId: doomed.id,
          snapshotSeq: 0,
        });
        owner.store.activateShare("share-token-0123456789ab", {});
        owner.store.deleteTask(doomed.id);
        {
          const ticket = await mintTicket(owner);
          const resp = await fetch(
            `${owner.origin}/api/v1/events/stream?ticket=${encodeURIComponent(ticket)}`,
            { headers: { "X-WebAgent-Parents": doomed.id } },
          );
          assert.equal(resp.status, 404);
          const body = (await resp.json()) as { code?: string };
          assert.equal(body.code, "task_not_routed");
        }

        // 5) Hub subscribes via POST /api/v1/sse-ticket (with bearer), then
        //    GET /api/v1/events/stream?ticket=... (with X-WebAgent-Parents, NO Authorization)
        await hub.wirePeers([{ alias: "owner", target: owner }]);
        const r1 = seedRemoteChildEdge({
          hub,
          owner,
          hostAlias: "owner",
          hubAliasOnOwner: "hub",
          localParentId: hub.store.rootTaskId,
          remoteTaskId: "r1-ticket",
          title: "R1",
        });
        await waitUntil(
          () => hasScopedClient(owner, r1.id),
          3_000,
          "expected hub upstream to connect using ticket flow",
        );

        const ticketReq = hub.outbound.find(
          (r) => r.path === "/api/v1/sse-ticket",
        );
        assert.ok(ticketReq, "hub called POST /api/v1/sse-ticket");
        assert.equal(ticketReq.method, "POST");
        assert.ok(ticketReq.authorization?.startsWith("Bearer "));

        const streamReq = hub.outbound.find((r) =>
          r.path.startsWith("/api/v1/events/stream?ticket="),
        );
        assert.ok(streamReq, "hub called GET /api/v1/events/stream?ticket=...");
        assert.equal(streamReq.method, "GET");
        assert.equal(streamReq.parentsScope, r1.id);
        assert.equal(
          streamReq.authorization,
          null,
          "stream request carries no bearer",
        );
      } finally {
        await hub.close();
        await owner.close();
      }
    });

    it("logs upstream 401 with existing host failure reason without altering healthy link state", async () => {
      const owner = await createAddressingNode({
        name: "owner",
        enableSseRelay: true,
      });
      const hub = await createAddressingNode({
        name: "hub",
        enableSseRelay: true,
      });
      try {
        // Standalone HostRegistry with a simulated healthy link worker state
        let pushLinkState!: (
          state: "connecting" | "connected" | "unreachable",
        ) => void;
        const registry = new HostRegistry(
          {
            owner: {
              url: owner.origin,
              token: "wat_invalid_relay_token",
            },
          },
          {
            listLinks: () => [],
            createLinkWorker: ({ onState }) => {
              pushLinkState = onState;
              return {
                start: () => {
                  onState("connected");
                },
                stop: () => {},
                wakeOutbox: () => {},
              };
            },
          },
        );
        registry.start();
        assert.equal(registry.listHostStatus()[0].state, "connected");

        const failures: HostUnreachableReason[] = [];
        const relay = new RemoteSseRelay({
          openStream: (host, remoteTaskId, signal) =>
            registry.openTaskEventStream(host, remoteTaskId, signal),
          listEdges: () => [
            {
              host: "owner",
              remoteTaskId: "r-401",
              localParentTaskId: hub.store.rootTaskId,
            },
          ],
          onEdgesChanged: () => () => {},
          onConnected: () => {},
          onFrame: () => {},
          onFailure: (_edge, reason) => {
            failures.push(reason);
          },
          retryDelay: () => 5_000,
        });
        relay.start();
        try {
          await waitUntil(
            () => failures.length >= 1,
            3_000,
            "expected 401 relay failure",
          );
          assert.equal(failures[0], "unauthorized");
          // Operator host-state model stays untouched by relay failure
          assert.equal(registry.listHostStatus()[0].state, "connected");
          assert.equal(registry.listHostStatus()[0].reason, undefined);
          void pushLinkState;
        } finally {
          relay.stop();
          registry.stopAll();
        }
      } finally {
        await hub.close();
        await owner.close();
      }
    });

    it("parses and relays SSE frames split across arbitrary chunks byte-identically without relaying connected or heartbeat", async () => {
      const encoder = new TextEncoder();
      const connectedRaw = `data: {"type":"connected","clientId":"cl-1","pendingCount":5}\n\n`;
      const heartbeatRaw = `event: heartbeat\ndata: {}\n\n`;
      const msg1Raw = `data: {"type":"message_chunk","taskId":"t1","text":"héllo 🌍"}\n\n`;
      const msg2Raw = `data: {"feed":"t1","pos":1,"prev":0,"data":{"type":"assistant_message"}}\n\n`;
      const fullBytes = encoder.encode(
        connectedRaw + heartbeatRaw + msg1Raw + msg2Raw,
      );

      // Split into tiny 3-byte chunks so UTF-8 codepoints, JSON, and \n\n all cross chunk boundaries
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          for (let i = 0; i < fullBytes.length; i += 3) {
            controller.enqueue(
              fullBytes.subarray(i, Math.min(i + 3, fullBytes.length)),
            );
          }
          controller.close();
        },
      });

      const controller = new AbortController();
      let connectedCount = 0;
      let activityCount = 0;
      const relayed: string[] = [];

      await assert.rejects(
        () =>
          consumeBrowserSseStream(stream, {
            signal: controller.signal,
            isLive: () => true,
            onConnected: () => {
              connectedCount += 1;
            },
            onActivity: () => {
              activityCount += 1;
            },
            onFrame: (rawFrame) => {
              relayed.push(rawFrame);
            },
          }),
        /network/,
      );

      assert.equal(connectedCount, 1);
      assert.equal(
        activityCount,
        1,
        "heartbeat triggers activity without relaying",
      );
      assert.deepEqual(relayed, [msg1Raw, msg2Raw]);
    });
  });

  describe("recovery", () => {
    it("breaks one of two opposite edges -> disconnects ancestor browser only, leaves unrelated reverse stream intact, bounded reconnects, preserves post-snapshot ephemeral ordering", async () => {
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
      let browserA: SseStreamHandle | null = null;
      let browserA2: SseStreamHandle | null = null;
      let browserB: SseStreamHandle | null = null;
      try {
        await nodeA.wirePeers([{ alias: "B", target: nodeB }]);
        await nodeB.wirePeers([{ alias: "A", target: nodeA }]);

        const pA = seedLocalTask(
          nodeA,
          "pA-rec",
          nodeA.store.rootTaskId,
          "P_A",
        );
        const pB = seedLocalTask(
          nodeB,
          "pB-rec",
          nodeB.store.rootTaskId,
          "P_B",
        );

        const rB = seedRemoteChildEdge({
          hub: nodeA,
          owner: nodeB,
          hostAlias: "B",
          hubAliasOnOwner: "A",
          localParentId: pA.id,
          remoteTaskId: "rB-rec",
          title: "R_B",
        });
        const rA = seedRemoteChildEdge({
          hub: nodeB,
          owner: nodeA,
          hostAlias: "A",
          hubAliasOnOwner: "B",
          localParentId: pB.id,
          remoteTaskId: "rA-rec",
          title: "R_A",
        });

        await waitUntil(
          () => hasScopedClient(nodeB, rB.id) && hasScopedClient(nodeA, rA.id),
          3_000,
          "expected both opposite edges connected",
        );

        // Capture the clientId of B's reverse scoped stream (scope=R_A) on A
        const reverseClientOnA = [...nodeA.sseManager.clients.values()].find(
          (c) => c.scopeTaskId === rA.id,
        );
        assert.ok(reverseClientOnA, "reverse scoped stream exists on A");
        const reverseClientIdBefore = reverseClientOnA.id;

        browserA = await openSseStream(nodeA);
        browserB = await openSseStream(nodeB);

        const streamOpensBefore = nodeA.outbound.filter((r) =>
          r.path.startsWith("/api/v1/events/stream"),
        ).length;

        // Break ONLY edge P_A@A -> R_B@B by closing A's scoped client on B
        const edgeClientOnB = [...nodeB.sseManager.clients.values()].find(
          (c) => c.scopeTaskId === rB.id,
        );
        assert.ok(edgeClientOnB);
        edgeClientOnB.res.end();

        // Publish a missed persisted event on R_B while disconnected (or during reconnect)
        nodeB.store.saveEvent(
          rB.id,
          "assistant_message",
          { text: "during-outage" },
          { from_ref: "agent" },
        );

        // Wait for A's upstream to reconnect -> A disconnects browserA
        await waitForEnded(
          browserA,
          2_000,
          "expected ancestor browserA to disconnect on upstream reconnect",
        );
        assert.equal(
          browserA.isEnded(),
          true,
          "ancestor browserA disconnected on upstream reconnect",
        );

        // Reconnect browserA, take snapshot + catch-up events, then publish a post-snapshot ephemeral update
        browserA2 = await openSseStream(nodeA);
        const catchup = await httpJson(
          nodeA.origin,
          `/api/v1/tasks/${encodeURIComponent(rB.id)}/events`,
          { token: nodeA.userToken },
        );
        assert.equal(catchup.status, 200);
        const events = (catchup.json as { events: unknown[] }).events;
        assert.ok(
          events.some((e) => JSON.stringify(e).includes("during-outage")),
          "browserA catches up persisted event via routed events endpoint",
        );

        // Post-snapshot ephemeral update must arrive live on browserA2
        nodeB.sseManager.broadcast({
          type: "message_chunk",
          taskId: rB.id,
          text: "after-snapshot-ephemeral",
        });
        await waitUntil(
          () =>
            countFrames(
              browserA2!,
              (f) =>
                f.json?.type === "message_chunk" &&
                f.json.taskId === rB.id &&
                f.json.text === "after-snapshot-ephemeral",
            ) === 1,
          3_000,
          "expected post-snapshot ephemeral update on reconnected browserA2",
        );

        // Unrelated reverse stream (scope=R_A on A) and browserB were NOT disconnected!
        assert.equal(
          browserB.isEnded(),
          false,
          "unrelated browserB was not disconnected",
        );
        const reverseClientAfter = [...nodeA.sseManager.clients.values()].find(
          (c) => c.scopeTaskId === rA.id,
        );
        assert.equal(
          reverseClientAfter?.id,
          reverseClientIdBefore,
          "unrelated reverse scoped stream on A was not disconnected",
        );

        // Reconnects are bounded (exactly 1 reconnect on the broken edge)
        await new Promise((r) => setTimeout(r, 120));
        const streamOpensAfter = nodeA.outbound.filter((r) =>
          r.path.startsWith("/api/v1/events/stream"),
        ).length;
        assert.equal(
          streamOpensAfter - streamOpensBefore,
          1,
          "reconnect count is bounded to 1",
        );
      } finally {
        browserA?.close();
        browserA2?.close();
        browserB?.close();
        await nodeA.close();
        await nodeB.close();
      }
    });

    it("delivers live output when a new edge is created and its task is opened and prompted immediately", async () => {
      const hub = await createAddressingNode({
        name: "hub",
        enableSseRelay: true,
        sseRetryDelay: () => 40,
      });
      const owner = await createAddressingNode({
        name: "owner",
        enableSseRelay: true,
      });
      let browserBefore: SseStreamHandle | null = null;
      let browserAfter: SseStreamHandle | null = null;
      try {
        await hub.wirePeers([{ alias: "owner", target: owner }]);
        browserBefore = await openSseStream(hub);

        // Create a brand new remote edge while browser is already open
        const rNew = seedRemoteChildEdge({
          hub,
          owner,
          hostAlias: "owner",
          hubAliasOnOwner: "hub",
          localParentId: hub.store.rootTaskId,
          remoteTaskId: "r-new-immediate",
          title: "NewImmediate",
        });

        // First connect of the new edge disconnects affected hub browser so it re-baselines
        await waitForEnded(
          browserBefore,
          2_000,
          "expected hub browser to disconnect on new edge first connect",
        );
        assert.equal(browserBefore.isEnded(), true);
        assert.equal(hasScopedClient(owner, rNew.id), true);

        // Browser reconnects and prompts immediately
        browserAfter = await openSseStream(hub);
        const promptResp = await httpJson(
          hub.origin,
          `/api/v1/tasks/${encodeURIComponent(rNew.id)}/prompt`,
          {
            method: "POST",
            token: hub.userToken,
            body: { text: "go" },
          },
        );
        assert.equal(promptResp.status, 202);

        owner.sseManager.broadcast({
          type: "message_chunk",
          taskId: rNew.id,
          text: "live-after-immediate-prompt",
        });
        await waitUntil(
          () =>
            countFrames(
              browserAfter!,
              (f) =>
                f.json?.type === "message_chunk" &&
                f.json.taskId === rNew.id &&
                f.json.text === "live-after-immediate-prompt",
            ) === 1,
          3_000,
          "expected live output after immediate open and prompt",
        );
      } finally {
        browserBefore?.close();
        browserAfter?.close();
        await hub.close();
        await owner.close();
      }
    });

    it("cancels in-flight connect and retry on edge removal (delete cascade and child_left) so stale callbacks never reattach", async () => {
      const hub = await createAddressingNode({
        name: "hub",
        enableSseRelay: true,
        sseRetryDelay: () => 50,
      });
      const owner = await createAddressingNode({
        name: "owner",
        enableSseRelay: true,
      });
      try {
        await hub.wirePeers([{ alias: "owner", target: owner }]);

        // Hold stream opens so we can remove the edge while an attempt is in-flight
        let releaseFirstAttempt!: () => void;
        let blockedAttempts = 0;
        hub.setFetchInterceptor(async (input, init, next) => {
          const url =
            typeof input === "string"
              ? input
              : input instanceof URL
                ? input.toString()
                : input.url;
          if (url.includes("/api/v1/events/stream")) {
            blockedAttempts += 1;
            await new Promise<void>((resolve) => {
              releaseFirstAttempt = resolve;
              init?.signal?.addEventListener(
                "abort",
                () => {
                  resolve();
                },
                { once: true },
              );
            });
            if (init?.signal?.aborted) {
              throw new DOMException("Aborted", "AbortError");
            }
          }
          return next(input, init);
        });

        // Case 1: edge removal via local delete cascade
        const localParent = seedLocalTask(
          hub,
          "p-del-race",
          hub.store.rootTaskId,
          "DelRace",
        );
        const rDel = seedRemoteChildEdge({
          hub,
          owner,
          hostAlias: "owner",
          hubAliasOnOwner: "hub",
          localParentId: localParent.id,
          remoteTaskId: "r-del-race",
          title: "RDel",
        });
        await waitUntil(
          () => blockedAttempts === 1,
          2_000,
          "expected in-flight stream attempt",
        );
        const relay = hub.remoteSseRelay;
        assert.ok(relay);
        assert.equal(relay.activeEdgeCount(), 1);

        // Delete parent locally while attempt is in flight
        hub.store.deleteTask(localParent.id);
        releaseFirstAttempt();
        assert.equal(relay.activeEdgeCount(), 0);

        await new Promise((r) => setTimeout(r, 140));
        assert.equal(
          blockedAttempts,
          1,
          "no retry fires after delete cascade removal",
        );
        assert.equal(hasScopedClient(owner, rDel.id), false);

        // Case 2: edge removal via child_left while failing & retrying
        hub.setFetchInterceptor(async (input, init, next) => {
          const url =
            typeof input === "string"
              ? input
              : input instanceof URL
                ? input.toString()
                : input.url;
          if (url.includes("/api/v1/events/stream")) {
            return new Response("upstream down", { status: 503 });
          }
          return next(input, init);
        });
        const rLeft = seedRemoteChildEdge({
          hub,
          owner,
          hostAlias: "owner",
          hubAliasOnOwner: "hub",
          localParentId: hub.store.rootTaskId,
          remoteTaskId: "r-child-left",
          title: "RLeft",
        });
        await waitUntil(
          () => hub.relayFailures.length >= 1,
          2_000,
          "expected retry failure",
        );
        assert.equal(relay.activeEdgeCount(), 1);

        // Apply child_left link feed operation to remove the edge while retry timer is armed
        hub.store.applyLinkFeedOperation({
          remoteRole: "child",
          remoteHost: "owner",
          expectedApplied: 0,
          nextApplied: 1,
          envelope: {
            id: "child-left-1",
            category: "relation",
            data: {
              kind: "child_left",
              parentTaskId: hub.store.rootTaskId,
              childTaskId: rLeft.id,
              accountOpen: false,
            },
          },
        });
        assert.equal(relay.activeEdgeCount(), 0);
        const failuresAfterRemove = hub.relayFailures.length;
        await new Promise((r) => setTimeout(r, 150));
        assert.equal(
          hub.relayFailures.length,
          failuresAfterRemove,
          "retry timer cancelled on child_left; stale retry never fires",
        );
      } finally {
        await hub.close();
        await owner.close();
      }
    });

    it("recovers an open hub page after owner restarts with SQLite kept", async () => {
      const hub = await createAddressingNode({
        name: "hub",
        enableSseRelay: true,
        sseRetryDelay: () => 50,
      });
      const owner = await createAddressingNode({
        name: "owner",
        enableSseRelay: true,
      });
      let browser1: SseStreamHandle | null = null;
      let browser2: SseStreamHandle | null = null;
      try {
        await hub.wirePeers([{ alias: "owner", target: owner }]);
        const r1 = seedRemoteChildEdge({
          hub,
          owner,
          hostAlias: "owner",
          hubAliasOnOwner: "hub",
          localParentId: hub.store.rootTaskId,
          remoteTaskId: "r-restart",
          title: "RRestart",
        });
        await waitUntil(() => hasScopedClient(owner, r1.id), 3_000);

        browser1 = await openSseStream(hub);

        // Restart owner on the same port keeping its SQLite dir
        await owner.restart(undefined, { keepPort: true });

        // Hub upstream reconnects to restarted owner and disconnects browser1 to trigger recovery
        await waitForEnded(
          browser1,
          2_000,
          "expected hub browser to disconnect on owner restart reconnect",
        );
        await waitUntil(() => hasScopedClient(owner, r1.id), 3_000);

        browser2 = await openSseStream(hub);
        owner.sseManager.broadcast({
          type: "message_chunk",
          taskId: r1.id,
          text: "after-owner-restart",
        });
        await waitUntil(
          () =>
            countFrames(
              browser2!,
              (f) =>
                f.json?.type === "message_chunk" &&
                f.json.taskId === r1.id &&
                f.json.text === "after-owner-restart",
            ) === 1,
          3_000,
          "expected live output after owner restart",
        );
      } finally {
        browser1?.close();
        browser2?.close();
        await hub.close();
        await owner.close();
      }
    });
  });

  describe("detail children and external parentId", () => {
    it("returns live direct children (no tombstones, no archive filter, zero downstream requests) and external parentId on GET /tasks/:id only", async () => {
      const hub = await createAddressingNode({ name: "hub" });
      const owner = await createAddressingNode({ name: "owner" });
      try {
        await hub.wirePeers([{ alias: "owner", target: owner }]);

        const pHub = seedLocalTask(
          hub,
          "p-hub",
          hub.store.rootTaskId,
          "HubParent",
        );
        const localLiveChild = seedLocalTask(
          hub,
          "c-local-live",
          pHub.id,
          "LocalLive",
        );
        const tombChild = seedLocalTask(
          hub,
          "c-local-tomb",
          pHub.id,
          "LocalTombstone",
        );
        hub.store.insertSharePreview({
          token: "share-tomb-0123456789abc",
          taskId: tombChild.id,
          snapshotSeq: 0,
        });
        hub.store.activateShare("share-tomb-0123456789abc", {});
        hub.store.deleteTask(tombChild.id);

        const r1 = seedRemoteChildEdge({
          hub,
          owner,
          hostAlias: "owner",
          hubAliasOnOwner: "hub",
          localParentId: pHub.id,
          remoteTaskId: "r1-detail",
          title: "RemoteChildTitle",
        });

        // Owner-side live direct child of R1 (note R1 is archived locally on owner!)
        const ownerSub = seedLocalTask(owner, "r1-sub", r1.id, "OwnerSub");
        // Owner-side tombstoned direct child of R1 (must be excluded!)
        const ownerTomb = seedLocalTask(owner, "r1-tomb", r1.id, "OwnerTomb");
        owner.store.insertSharePreview({
          token: "share-otmb-0123456789abc",
          taskId: ownerTomb.id,
          snapshotSeq: 0,
        });
        owner.store.activateShare("share-otmb-0123456789abc", {});
        owner.store.deleteTask(ownerTomb.id);

        // 1) Local detail on hub makes ZERO downstream requests
        hub.outbound.length = 0;
        const hubDetailResp = await httpJson(
          hub.origin,
          `/api/v1/tasks/${encodeURIComponent(pHub.id)}`,
          { token: hub.userToken },
        );
        assert.equal(hubDetailResp.status, 200);
        assert.equal(
          hub.outbound.length,
          0,
          "building local detail children makes zero downstream requests",
        );
        const hubDetail = hubDetailResp.json as {
          parentId: string | null;
          children: Array<Record<string, unknown>>;
        };
        assert.equal(hubDetail.parentId, hub.store.rootTaskId);
        assert.deepEqual(hubDetail.children, [
          {
            id: localLiveChild.id,
            title: "LocalLive",
            workflowStatus: "idle",
          },
          {
            id: r1.id,
            title: "RemoteChildTitle",
            host: "owner",
          },
        ]);
        // Remote child has NO workflowStatus field
        const remoteChildEntry = hubDetail.children.find((c) => c.id === r1.id);
        assert.ok(remoteChildEntry);
        assert.equal("workflowStatus" in remoteChildEntry, false);

        // 2) Remote detail for R1 answered by owner has same shape, includes archived children,
        //    excludes tombstones, and returns external parentId (pHub.id)
        const r1DetailResp = await httpJson(
          hub.origin,
          `/api/v1/tasks/${encodeURIComponent(r1.id)}`,
          { token: hub.userToken },
        );
        assert.equal(r1DetailResp.status, 200);
        const r1Detail = r1DetailResp.json as {
          id: string;
          parentId: string | null;
          archived: boolean;
          children: Array<Record<string, unknown>>;
        };
        assert.equal(r1Detail.id, r1.id);
        assert.equal(
          r1Detail.parentId,
          pHub.id,
          "detail returns external parentId",
        );
        assert.equal(
          r1Detail.archived,
          true,
          "archived definition unchanged on owner",
        );
        assert.deepEqual(r1Detail.children, [
          {
            id: ownerSub.id,
            title: "OwnerSub",
            workflowStatus: "idle",
          },
        ]);

        // 3) Owner list & archive keep local parentId = null (detail projection only!)
        const ownerArchivedList = await httpJson(
          owner.origin,
          "/api/v1/tasks?archived=true",
          { token: owner.userToken },
        );
        assert.equal(ownerArchivedList.status, 200);
        const r1ListRow = (
          ownerArchivedList.json as Array<{
            id: string;
            parentId: string | null;
          }>
        ).find((t) => t.id === r1.id);
        assert.ok(r1ListRow);
        assert.equal(
          r1ListRow.parentId,
          null,
          "list keeps local parentId = null",
        );
      } finally {
        await hub.close();
        await owner.close();
      }
    });
  });
});
