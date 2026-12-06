import assert from "node:assert/strict";
import { chmodSync, mkdirSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { signAttachmentUrl } from "../src/auth.ts";
const RELAY_TEST_BODY_LIMIT = 64 * 1024 * 1024;
import {
  apiRequest,
  createAddressingNode,
  type AddressingNode,
} from "./remote-addressing-helpers.ts";

function asObj(value: unknown): Record<string, unknown> {
  assert.equal(typeof value, "object");
  assert.ok(value !== null && !Array.isArray(value));
  return value as Record<string, unknown>;
}

async function fetchJsonWithHeaders(
  origin: string,
  path: string,
  token?: string,
): Promise<{ status: number; headers: Headers; body: unknown }> {
  const res = await fetch(`${origin}${path}`, {
    headers: token ? { authorization: `Bearer ${token}` } : undefined,
  });
  const text = await res.text();
  return {
    status: res.status,
    headers: res.headers,
    body: text ? (JSON.parse(text) as unknown) : null,
  };
}

async function createRemoteChild(
  parentOrigin: string,
  token: string,
  parentId: string,
  host: string,
  agentId: string,
  cwd: string,
): Promise<string> {
  const res = await apiRequest(
    parentOrigin,
    "POST",
    `/api/v1/tasks/${encodeURIComponent(parentId)}/create?host=${encodeURIComponent(host)}`,
    {
      token,
      body: { agentId, cwd },
    },
  );
  assert.equal(res.status, 201, `createRemoteChild failed: ${res.rawText}`);
  const id = asObj(res.body).id;
  assert.equal(typeof id, "string");
  return id as string;
}

function assertDistinctSecrets(nodes: readonly AddressingNode[]): void {
  const secrets = nodes.map((node) => node.attachmentSecret.toString("hex"));
  assert.equal(new Set(secrets).size, secrets.length);
}

describe("two-stage machine addressing (?at=&host=)", () => {
  // The test intentionally covers the whole three-instance routing matrix.
  // eslint-disable-next-line complexity
  it("routes all five endpoints across local, 1-hop R1, 2-hop R2, host-only, and real R1->hub round-trip", async () => {
    const r2 = await createAddressingNode({
      name: "r2",
      agentIds: ["r2-agent"],
      defaultAgentId: "r2-agent",
    });
    const r1 = await createAddressingNode({
      name: "r1",
      agentIds: ["r1-agent"],
      defaultAgentId: "r1-agent",
      forwardTimeoutMs: 2_000,
    });
    const hub = await createAddressingNode({
      name: "hub",
      agentIds: ["hub-agent", "hub-alt"],
      defaultAgentId: "hub-agent",
    });
    await hub.wirePeers([{ alias: "peer-r1", target: r1 }]);
    await r1.wirePeers([
      { alias: "peer-r2", target: r2 },
      { alias: "back-to-hub", target: hub },
    ]);

    const nodes: AddressingNode[] = [hub, r1, r2];
    try {
      assertDistinctSecrets(nodes);
      // Distinct directories and hidden files per node so hitting the wrong node fails
      const hubDir = join(hub.dir, "hub-only");
      const r1Dir = join(r1.dir, "r1-only");
      const r1Dir2 = join(r1.dir, "r1-only-2");
      const r2Dir = join(r2.dir, "r2-only");
      mkdirSync(join(hubDir, "sub-hub"), { recursive: true });
      mkdirSync(join(hubDir, ".secret-hub"), { recursive: true });
      mkdirSync(join(r1Dir, "sub-r1"), { recursive: true });
      mkdirSync(join(r1Dir, ".secret-r1"), { recursive: true });
      mkdirSync(r1Dir2, { recursive: true });
      mkdirSync(join(r2Dir, "sub-r2"), { recursive: true });
      mkdirSync(join(r2Dir, ".secret-r2"), { recursive: true });
      const encodedName = "same owner # note.txt";
      writeFileSync(join(hubDir, encodedName), "hub bytes");
      writeFileSync(join(r1Dir, encodedName), "r1 bytes");
      writeFileSync(join(r2Dir, encodedName), "r2 owner bytes");
      const largePath = join(r2Dir, "owner-large.bin");
      writeFileSync(largePath, "");
      truncateSync(largePath, RELAY_TEST_BODY_LIMIT + 1);

      hub.store.touchRecentPath(hubDir);
      // Touch two distinct recents on R1 so `limit=1` genuinely truncates 2 -> 1
      r1.store.touchRecentPath(r1Dir2);
      r1.store.touchRecentPath(r1Dir);
      r2.store.touchRecentPath(r2Dir);

      const hubRootId = hub.store.rootTaskId;
      // Create a local task on hub with hubDir so hub has a distinct recent path
      const hubLocalRes = await apiRequest(
        hub.origin,
        "POST",
        "/api/v1/tasks",
        {
          token: hub.userToken,
          body: { parentId: hubRootId, agentId: "hub-agent", cwd: hubDir },
        },
      );
      assert.equal(hubLocalRes.status, 201);

      const r1TaskId = await createRemoteChild(
        hub.origin,
        hub.userToken,
        hubRootId,
        "peer-r1",
        "r1-agent",
        r1Dir,
      );
      const r2TaskId = await createRemoteChild(
        hub.origin,
        hub.userToken,
        r1TaskId,
        "peer-r2",
        "r2-agent",
        r2Dir,
      );
      const routeAnchorId = "000-route-anchor";
      const r2DescendantId = "000-route-target";
      r2.store.createTask(
        routeAnchorId,
        r2.dir,
        "auto",
        "r2-agent",
        "route-anchor-session",
        r2TaskId,
      );
      r2.store.createTask(
        r2DescendantId,
        r2.dir,
        "auto",
        "r2-agent",
        "route-target-session",
        routeAnchorId,
      );

      // 1. Unparameterized calls behave identically to local
      const plainAgents = await apiRequest(
        hub.origin,
        "GET",
        "/api/v1/agents",
        { token: hub.userToken },
      );
      assert.equal(plainAgents.status, 200);
      assert.deepEqual(
        (asObj(plainAgents.body).agents as Array<{ id: string }>).map(
          (a) => a.id,
        ),
        ["hub-agent", "hub-alt"],
      );

      // 2. at=local task strips at and hits local handler
      const localAgents = await apiRequest(
        hub.origin,
        "GET",
        `/api/v1/agents?at=${encodeURIComponent(hubRootId)}`,
        { token: hub.userToken },
      );
      assert.equal(localAgents.status, 200);
      assert.deepEqual(
        (asObj(localAgents.body).agents as Array<{ id: string }>).map(
          (a) => a.id,
        ),
        ["hub-agent", "hub-alt"],
      );

      const localHosts = await apiRequest(
        hub.origin,
        "GET",
        `/api/v1/hosts?at=${encodeURIComponent(hubRootId)}`,
        { token: hub.userToken },
      );
      assert.equal(localHosts.status, 200);
      assert.deepEqual(
        (localHosts.body as Array<{ name: string }>).map((h) => h.name),
        ["peer-r1"],
      );

      // 3. at=R1 (1-hop) on all 5 endpoints + param passthrough + Cache-Control
      const r1Agents = await apiRequest(
        hub.origin,
        "GET",
        `/api/v1/agents?at=${encodeURIComponent(r1TaskId)}`,
        { token: hub.userToken },
      );
      assert.equal(r1Agents.status, 200);
      assert.deepEqual(
        (asObj(r1Agents.body).agents as Array<{ id: string }>).map((a) => a.id),
        ["r1-agent"],
      );

      const r1Hosts = await apiRequest(
        hub.origin,
        "GET",
        `/api/v1/hosts?at=${encodeURIComponent(r1TaskId)}`,
        { token: hub.userToken },
      );
      assert.equal(r1Hosts.status, 200);
      assert.deepEqual(
        (r1Hosts.body as Array<{ name: string }>).map((h) => h.name).sort(),
        ["back-to-hub", "peer-r2"],
      );

      const r1RecentsAll = await apiRequest(
        hub.origin,
        "GET",
        `/api/v1/recent-paths?at=${encodeURIComponent(r1TaskId)}`,
        { token: hub.userToken },
      );
      assert.equal(r1RecentsAll.status, 200);
      assert.equal((r1RecentsAll.body as Array<{ cwd: string }>).length, 2);

      const r1Recents = await apiRequest(
        hub.origin,
        "GET",
        `/api/v1/recent-paths?limit=1&at=${encodeURIComponent(r1TaskId)}`,
        { token: hub.userToken },
      );
      assert.equal(r1Recents.status, 200);
      const r1Paths = r1Recents.body as Array<{ cwd: string }>;
      assert.equal(r1Paths.length, 1);
      assert.ok([r1Dir, r1Dir2].includes(r1Paths[0].cwd));

      const r1Info = await fetchJsonWithHeaders(
        hub.origin,
        `/api/v1/files/info?path=${encodeURIComponent(r1Dir)}&at=${encodeURIComponent(r1TaskId)}`,
        hub.userToken,
      );
      assert.equal(r1Info.status, 200);
      assert.equal(asObj(r1Info.body).kind, "dir");
      assert.equal(r1Info.headers.get("cache-control"), "no-store");

      const r1ListNoHidden = await fetchJsonWithHeaders(
        hub.origin,
        `/api/v1/files/list?path=${encodeURIComponent(r1Dir)}&at=${encodeURIComponent(r1TaskId)}`,
        hub.userToken,
      );
      assert.equal(r1ListNoHidden.status, 200);
      assert.equal(r1ListNoHidden.headers.get("cache-control"), "no-store");
      const r1NamesNoHidden = (
        asObj(r1ListNoHidden.body).entries as Array<{ name: string }>
      ).map((e) => e.name);
      assert.ok(r1NamesNoHidden.includes("sub-r1"));
      assert.ok(!r1NamesNoHidden.includes(".secret-r1"));

      const r1ListHidden = await apiRequest(
        hub.origin,
        "GET",
        `/api/v1/files/list?path=${encodeURIComponent(r1Dir)}&hidden=1&at=${encodeURIComponent(r1TaskId)}`,
        { token: hub.userToken },
      );
      assert.equal(r1ListHidden.status, 200);
      const r1NamesHidden = (
        asObj(r1ListHidden.body).entries as Array<{ name: string }>
      ).map((e) => e.name);
      assert.ok(r1NamesHidden.includes(".secret-r1"));

      // 4. at=R2 (2-hop)
      const r2Agents = await apiRequest(
        hub.origin,
        "GET",
        `/api/v1/agents?at=${encodeURIComponent(r2TaskId)}`,
        { token: hub.userToken },
      );
      assert.equal(r2Agents.status, 200);
      assert.deepEqual(
        (asObj(r2Agents.body).agents as Array<{ id: string }>).map((a) => a.id),
        ["r2-agent"],
      );

      const r2Info = await fetchJsonWithHeaders(
        hub.origin,
        `/api/v1/files/info?path=${encodeURIComponent(join(r2Dir, encodedName))}&at=${encodeURIComponent(r2TaskId)}`,
        hub.userToken,
      );
      assert.equal(r2Info.status, 200);
      const signedPath = String(asObj(r2Info.body).contentUrl);
      assert.match(signedPath, /^\/api\/v1\/files\/content\?/);
      const addressedContentUrl = `${signedPath}&at=${encodeURIComponent(r2TaskId)}`;
      const signedContent = await fetch(`${hub.origin}${addressedContentUrl}`);
      assert.equal(signedContent.status, 200);
      assert.equal(await signedContent.text(), "r2 owner bytes");
      assert.equal(signedContent.headers.get("cache-control"), "no-store");
      assert.equal(
        signedContent.headers.get("x-content-type-options"),
        "nosniff",
      );
      assert.equal(
        signedContent.headers.get("content-security-policy"),
        "default-src 'none'",
      );
      assert.match(
        signedContent.headers.get("content-disposition") ?? "",
        /^inline; filename="same owner # note\.txt"/,
      );

      const invalidContent = await fetch(
        `${hub.origin}${addressedContentUrl.replace(/sig=[^&]+/, "sig=invalid")}`,
      );
      const invalidText = await invalidContent.text();
      assert.equal(invalidContent.status, 401);
      assert.equal(JSON.parse(invalidText).error, "Unauthorized");
      assert.equal(invalidText.includes("r2 owner bytes"), false);
      const expiredContent = new URL(`${hub.origin}${addressedContentUrl}`);
      const signedPathAndQuery = new URL(signedPath, r2.origin);
      const expiredSignature = new URLSearchParams(
        signAttachmentUrl(
          `${signedPathAndQuery.pathname}?path=${encodeURIComponent(
            signedPathAndQuery.searchParams.get("path")!,
          )}`,
          r2.attachmentSecret,
          -60,
        ),
      );
      for (const [key, value] of expiredSignature) {
        expiredContent.searchParams.set(key, value);
      }
      const expired = await fetch(expiredContent);
      assert.equal(expired.status, 401);

      const externallySigned = new URL(`${hub.origin}${addressedContentUrl}`);
      const validSignature = new URLSearchParams(
        signAttachmentUrl(
          `${signedPathAndQuery.pathname}?path=${encodeURIComponent(
            signedPathAndQuery.searchParams.get("path")!,
          )}`,
          r2.attachmentSecret,
          60,
        ),
      );
      for (const [key, value] of validSignature) {
        externallySigned.searchParams.set(key, value);
      }
      const externallySignedResponse = await fetch(externallySigned);
      assert.equal(externallySignedResponse.status, 200);
      assert.equal(await externallySignedResponse.text(), "r2 owner bytes");

      hub.outbound.length = 0;
      r1.outbound.length = 0;
      const atHostInfo = await fetchJsonWithHeaders(
        hub.origin,
        `/api/v1/files/info?path=${encodeURIComponent(join(r2Dir, encodedName))}&at=${encodeURIComponent(r1TaskId)}&host=peer-r2`,
        hub.userToken,
      );
      assert.equal(atHostInfo.status, 200);
      assert.equal(hub.outbound.length, 1);
      assert.equal(hub.outbound[0]?.toHost, "peer-r1");
      assert.equal(hub.outbound[0]?.parentsScope, r1TaskId);
      assert.equal(r1.outbound.length, 1);
      assert.equal(r1.outbound[0]?.toHost, "peer-r2");
      assert.equal(r1.outbound[0]?.parentsScope, null);
      const atHostContent = await fetch(
        `${hub.origin}${String(asObj(atHostInfo.body).contentUrl)}&at=${encodeURIComponent(r1TaskId)}&host=peer-r2`,
      );
      assert.equal(await atHostContent.text(), "r2 owner bytes");

      r1.outbound.length = 0;
      const hostOnlyInfo = await fetchJsonWithHeaders(
        r1.origin,
        `/api/v1/files/info?path=${encodeURIComponent(join(r2Dir, encodedName))}&host=peer-r2`,
        r1.userToken,
      );
      assert.equal(hostOnlyInfo.status, 200);
      assert.equal(r1.outbound.length, 1);
      assert.equal(r1.outbound[0]?.toHost, "peer-r2");
      assert.equal(r1.outbound[0]?.parentsScope, null);
      const hostOnlyContent = await fetch(
        `${r1.origin}${String(asObj(hostOnlyInfo.body).contentUrl)}&host=peer-r2`,
      );
      assert.equal(await hostOnlyContent.text(), "r2 owner bytes");

      await r1.wirePeers([
        { alias: "peer-r2", target: r2, token: "not-a-peer-token" },
        { alias: "back-to-hub", target: hub },
      ]);
      const bearerRejected = await apiRequest(
        r1.origin,
        "GET",
        `/api/v1/files/info?path=${encodeURIComponent(join(r2Dir, encodedName))}&host=peer-r2`,
        { token: r1.userToken },
      );
      assert.equal(bearerRejected.status, 502);
      assert.equal(asObj(bearerRejected.body).code, "upstream_unauthorized");
      await r1.wirePeers([
        { alias: "peer-r2", target: r2 },
        { alias: "back-to-hub", target: hub },
      ]);

      await hub.wirePeers([
        { alias: "bad-r2", target: r2, token: "not-a-peer-token" },
        { alias: "peer-r1", target: r1 },
      ]);
      hub.store["db"]
        .prepare("DELETE FROM remote_tasks WHERE remote_role = 'child'")
        .run();
      hub.store.recordRemoteChild(hubRootId, routeAnchorId, "bad-r2");
      hub.store.recordRemoteChild(hubRootId, r1TaskId, "peer-r1");

      const largeInfo = await fetchJsonWithHeaders(
        hub.origin,
        `/api/v1/files/info?path=${encodeURIComponent(join(r2Dir, "owner-large.bin"))}&at=${encodeURIComponent(r2DescendantId)}`,
        hub.userToken,
      );
      assert.equal(largeInfo.status, 200);
      hub.outbound.length = 0;
      let earlierCandidateFailed = false;
      hub.setFetchInterceptor(async (input, init, next) => {
        if (
          new Headers(init?.headers).get("x-webagent-parents") === routeAnchorId
        ) {
          earlierCandidateFailed = true;
          throw new TypeError("earlier candidate failed");
        }
        return next(input, init);
      });
      const largeResponse = await fetch(
        `${hub.origin}${String(asObj(largeInfo.body).contentUrl)}&at=${encodeURIComponent(r2DescendantId)}`,
      );
      const largeText = await largeResponse.text();
      hub.setFetchInterceptor(undefined);
      assert.equal(largeResponse.status, 502);
      assert.equal(JSON.parse(largeText).code, "response_too_large");
      assert.equal(largeResponse.headers.get("content-disposition") ?? "", "");
      assert.equal(earlierCandidateFailed, true);
      assert.equal(hub.outbound.length, 1, JSON.stringify(hub.outbound));
      assert.notEqual(hub.outbound[0]?.parentsScope, routeAnchorId);

      hub.store["db"]
        .prepare(
          "DELETE FROM remote_tasks WHERE remote_role = 'child' AND remote_host = 'bad-r2'",
        )
        .run();
      await hub.wirePeers([{ alias: "peer-r1", target: r1 }]);

      r2.setRequestInterceptor(async (req, res) => {
        if (req.url?.includes("/api/v1/files/content")) {
          res.writeHead(200, { "Content-Type": "text/plain" });
          res.flushHeaders();
          return;
        }
        throw new Error(`unexpected stalled-body request: ${req.url}`);
      });
      const stalled = await fetch(
        `${hub.origin}${String(asObj(largeInfo.body).contentUrl)}&at=${encodeURIComponent(r2DescendantId)}`,
      );
      r2.setRequestInterceptor(undefined);
      assert.equal(stalled.status, 504);
      assert.equal(
        ((await stalled.json()) as { code: string }).code,
        "host_error",
      );

      // 5. host-only (no at): stage 2 directly on entry hub
      hub.outbound.length = 0;
      const hostOnlyAgents = await apiRequest(
        hub.origin,
        "GET",
        `/api/v1/agents?host=peer-r1`,
        { token: hub.userToken },
      );
      assert.equal(hostOnlyAgents.status, 200);
      assert.deepEqual(
        (asObj(hostOnlyAgents.body).agents as Array<{ id: string }>).map(
          (a) => a.id,
        ),
        ["r1-agent"],
      );
      // Stage 2 must strip at/host and omit X-WebAgent-Parents
      assert.equal(hub.outbound.length, 1);
      assert.equal(hub.outbound[0]?.path, "/api/v1/agents");
      assert.equal(hub.outbound[0]?.parentsScope, null);

      // 6. Two-stage: at=R1 & host=peer-r2 (neighbor of R1, unknown on hub)
      r1.outbound.length = 0;
      const twoStageList = await fetchJsonWithHeaders(
        hub.origin,
        `/api/v1/files/list?path=${encodeURIComponent(r2Dir)}&hidden=1&at=${encodeURIComponent(r1TaskId)}&host=peer-r2`,
        hub.userToken,
      );
      assert.equal(twoStageList.status, 200);
      assert.equal(twoStageList.headers.get("cache-control"), "no-store");
      const r2Names = (
        asObj(twoStageList.body).entries as Array<{ name: string }>
      ).map((e) => e.name);
      assert.ok(r2Names.includes("sub-r2"));
      assert.ok(r2Names.includes(".secret-r2"));
      assert.equal(r1.outbound.length, 1);
      assert.equal(r1.outbound[0]?.parentsScope, null);
      assert.ok(!r1.outbound[0]?.path.includes("at="));
      assert.ok(!r1.outbound[0]?.path.includes("host="));

      // 7. Real round-trip back to the entry machine itself without loop: hub -> r1 (at) -> hub (host=back-to-hub)
      hub.outbound.length = 0;
      r1.outbound.length = 0;
      const roundTrip = await apiRequest(
        hub.origin,
        "GET",
        `/api/v1/agents?at=${encodeURIComponent(r1TaskId)}&host=back-to-hub`,
        { token: hub.userToken },
      );
      assert.equal(roundTrip.status, 200);
      assert.deepEqual(
        (asObj(roundTrip.body).agents as Array<{ id: string }>).map(
          (a) => a.id,
        ),
        ["hub-agent", "hub-alt"],
      );
      assert.equal(hub.outbound.length, 1);
      assert.notEqual(
        hub.outbound[0]?.authorization,
        "Bearer not-a-peer-token",
      );
      assert.equal(r1.outbound.length, 1);
      assert.equal(r1.outbound[0]?.toHost, "back-to-hub");
      assert.equal(r1.outbound[0]?.parentsScope, null);
      assert.equal(r1.outbound[0]?.path, "/api/v1/agents");
    } finally {
      await Promise.all(nodes.map((n) => n.close()));
    }
  });

  it("distinguishes file 404 from task_not_routed 404, preserves 403, enforces auth before routing, and maps host errors", async () => {
    const r1 = await createAddressingNode({
      name: "r1",
      agentIds: ["r1-agent"],
      defaultAgentId: "r1-agent",
    });
    const hub = await createAddressingNode({
      name: "hub",
      agentIds: ["hub-agent"],
      defaultAgentId: "hub-agent",
      forwardTimeoutMs: 120,
      peers: [{ alias: "peer-r1", target: r1 }],
    });

    try {
      const hubRootId = hub.store.rootTaskId;
      const r1TaskId = await createRemoteChild(
        hub.origin,
        hub.userToken,
        hubRootId,
        "peer-r1",
        "r1-agent",
        r1.dir,
      );

      // 1. Auth gate still runs before routing
      const unauth = await apiRequest(
        hub.origin,
        "GET",
        `/api/v1/files/info?path=${encodeURIComponent(r1.dir)}&at=${encodeURIComponent(r1TaskId)}`,
      );
      assert.equal(unauth.status, 401);

      // 2. Missing at task -> 404 task_not_routed
      const badAt = await apiRequest(
        hub.origin,
        "GET",
        `/api/v1/files/info?path=${encodeURIComponent(r1.dir)}&at=nonexistent-task`,
        { token: hub.userToken },
      );
      assert.equal(badAt.status, 404);
      assert.equal(asObj(badAt.body).code, "task_not_routed");

      // 3. Missing file on valid remote task -> 404 WITHOUT task_not_routed
      const missingFile = await fetchJsonWithHeaders(
        hub.origin,
        `/api/v1/files/info?path=${encodeURIComponent(join(r1.dir, "does-not-exist"))}&at=${encodeURIComponent(r1TaskId)}`,
        hub.userToken,
      );
      assert.equal(missingFile.status, 404);
      assert.notEqual(asObj(missingFile.body).code, "task_not_routed");
      assert.equal(missingFile.headers.get("cache-control"), "no-store");

      // 4. Filesystem 403 preserved verbatim (only when non-root)
      if (process.getuid?.() !== 0) {
        const forbiddenDir = join(r1.dir, "no-read-dir");
        mkdirSync(forbiddenDir, { recursive: true });
        chmodSync(forbiddenDir, 0o000);
        try {
          const forbidden = await apiRequest(
            hub.origin,
            "GET",
            `/api/v1/files/list?path=${encodeURIComponent(forbiddenDir)}&host=peer-r1`,
            { token: hub.userToken },
          );
          assert.equal(forbidden.status, 403);
          assert.equal(asObj(forbidden.body).error, "Permission denied");
        } finally {
          chmodSync(forbiddenDir, 0o755);
        }
      }

      // 5. Unconfigured neighbor -> 400 host_not_configured
      const unconfigured = await apiRequest(
        hub.origin,
        "GET",
        `/api/v1/agents?host=missing-peer`,
        { token: hub.userToken },
      );
      assert.equal(unconfigured.status, 400);
      assert.equal(asObj(unconfigured.body).code, "host_not_configured");

      // 6. Invalid X-WebAgent-Parents -> 400 invalid_parents_scope
      const invalidScope = await apiRequest(
        hub.origin,
        "GET",
        `/api/v1/agents?at=${encodeURIComponent(r1TaskId)}`,
        { token: hub.userToken, parentsScope: "bad,scope" },
      );
      assert.equal(invalidScope.status, 400);
      assert.equal(asObj(invalidScope.body).code, "invalid_parents_scope");

      // 7. Short-injected 1-hop timeout -> 504 host_error
      r1.setRequestInterceptor(async (_req, _res, next) => {
        await new Promise((resolve) => setTimeout(resolve, 400));
        await next();
      });
      const timedOut = await apiRequest(
        hub.origin,
        "GET",
        `/api/v1/agents?host=peer-r1`,
        { token: hub.userToken },
      );
      r1.setRequestInterceptor(undefined);
      assert.equal(timedOut.status, 504);
      assert.equal(asObj(timedOut.body).code, "host_error");

      // 8. Resource-signature 401 is terminal; a Bearer challenge still maps
      // to the peer credential failure.
      r1.setRequestInterceptor(async (_req, res) => {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized" }));
      });
      const unauthUpstream = await apiRequest(
        hub.origin,
        "GET",
        `/api/v1/agents?host=peer-r1`,
        { token: hub.userToken },
      );
      r1.setRequestInterceptor(undefined);
      assert.equal(unauthUpstream.status, 401);
      assert.equal(asObj(unauthUpstream.body).code, undefined);

      r1.setRequestInterceptor(async (_req, res) => {
        res.writeHead(401, {
          "Content-Type": "application/json",
          "WWW-Authenticate": 'Bearer realm="webagent"',
        });
        res.end(JSON.stringify({ error: "Unauthorized" }));
      });
      const bearerUpstream = await apiRequest(
        hub.origin,
        "GET",
        `/api/v1/agents?host=peer-r1`,
        { token: hub.userToken },
      );
      r1.setRequestInterceptor(undefined);
      assert.equal(bearerUpstream.status, 502);
      assert.equal(asObj(bearerUpstream.body).code, "upstream_unauthorized");
    } finally {
      await Promise.all([hub.close(), r1.close()]);
    }
  });
});
