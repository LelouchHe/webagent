import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Store } from "../src/store/index.ts";
import { AuthStore } from "../src/auth-store.ts";
import { createTestRequestHandler as createRequestHandler } from "./fixtures.ts";
import { hashToken } from "../src/auth.ts";
import { HostRegistry } from "../src/host/index.ts";

interface Response {
  status: number;
  body: unknown;
}

function request(port: number, path: string, token: string): Promise<Response> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path,
        headers: { Authorization: `Bearer ${token}` },
      },
      (res) => {
        let raw = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          raw += chunk;
        });
        res.on("end", () => {
          resolve({ status: res.statusCode!, body: JSON.parse(raw) });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

describe("multi-host routes", () => {
  let root: string;
  let store: Store;
  let authStore: AuthStore;
  let server: http.Server;
  let port: number;
  let apiToken: string;

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "webagent-host-routes-"));
    mkdirSync(join(root, "public"));
    store = new Store(root);
    authStore = new AuthStore(join(root, "auth.json"));
    await authStore.load();
    apiToken = (await authStore.addToken("hub", "api")).token;
    const hostRegistry = new HostRegistry({
      desk: { url: "http://desk.example", token: "wat_secret" },
    });
    const handler = createRequestHandler({
      attachmentSecret: Buffer.alloc(32, 7),
      store,
      authStore,
      hostRegistry,
      publicDir: join(root, "public"),
      dataDir: root,
      limits: { bash_output: 1024, image_upload: 1024 },
      sseManager: { broadcast: () => {} } as never,
      serverVersion: "1.2.3",
    });
    server = http.createServer(handler);
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    port = (server.address() as { port: number }).port;
  });

  after(async () => {
    await authStore.close();
    store.close();
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
    rmSync(root, { recursive: true, force: true });
  });

  it("describes the owner protocol and caller hash with existing endpoints", async () => {
    const version = await request(port, "/api/v1/version", apiToken);
    const verified = await request(port, "/api/v1/auth/verify", apiToken);
    assert.equal(version.status, 200);
    assert.deepEqual(Object.keys(version.body as object).sort(), ["server"]);
    assert.equal(verified.status, 200);
    assert.deepEqual(verified.body, {
      ok: true,
      name: "hub",
      scope: "api",
      hash: hashToken(apiToken),
    });
    assert.equal(JSON.stringify(verified.body).includes(apiToken), false);
  });

  it("allows api callers to read host status", async () => {
    const response = await request(port, "/api/v1/hosts", apiToken);
    assert.equal(response.status, 200);
    const [host] = response.body as Array<Record<string, unknown>>;
    assert.equal(host.name, "desk");
    assert.equal(host.url, "http://desk.example");
    assert.equal(host.state, "connecting");
    assert.match(String(host.since), /^\d{4}-\d{2}-\d{2}T/);
  });
});

describe("task list egress with remote children", () => {
  let root: string;
  let store: Store;
  let authStore: AuthStore;
  let server: http.Server;
  let port: number;
  let apiToken: string;
  let hostToken: string;
  let otherHostToken: string;
  let asked: ReadonlySet<string> | null = null;

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "webagent-host-list-"));
    mkdirSync(join(root, "public"));
    store = new Store(root);
    store.ensureRootTask(root);
    store.createDeferredRemoteTask({
      id: "remote-owned",
      cwd: root,
      source: "host",
      agentId: "mock",
      externalParentId: "external-parent",
      remoteHost: "owner-hub",
      title: "Remote owned",
      creationAnchor: { kind: "task_created" },
    });
    authStore = new AuthStore(join(root, "auth.json"));
    await authStore.load();
    apiToken = (await authStore.addToken("hub", "api")).token;
    hostToken = (await authStore.addToken("owner-hub", "api")).token;
    otherHostToken = (await authStore.addToken("other-hub", "api")).token;
    const handler = createRequestHandler({
      attachmentSecret: Buffer.alloc(32, 7),
      store,
      authStore,
      hostRegistry: {
        listHostStatus: () => [],
        async listRemoteChildrenOf(parentTaskIds) {
          asked = parentTaskIds;
          return [
            {
              id: "remote-child",
              relation: "child",
              host: "owner",
              title: "Remote child",
              workflowStatus: "done",
              parentTaskId: store.rootTaskId,
            },
          ];
        },
      },
      publicDir: join(root, "public"),
      dataDir: root,
      limits: { bash_output: 1024, image_upload: 1024 },
      sseManager: { broadcast: () => {} } as never,
      serverVersion: "1.2.3",
    });
    server = http.createServer(handler);
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    port = (server.address() as { port: number }).port;
  });

  after(async () => {
    await authStore.close();
    store.close();
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
    rmSync(root, { recursive: true, force: true });
  });

  it("appends the remote children of the listed parents", async () => {
    const response = await request(port, "/api/v1/tasks", apiToken);
    assert.equal(response.status, 200);
    const entries = response.body as Array<Record<string, unknown>>;
    assert.deepEqual(new Set(asked ?? []), new Set([store.rootTaskId]));
    assert.deepEqual(
      entries.find((entry) => entry.id === "remote-child"),
      {
        id: "remote-child",
        host: "owner",
        parentId: store.rootTaskId,
        title: "Remote child",
        workflowStatus: "done",
      },
    );

    const archivedResponse = await request(
      port,
      "/api/v1/tasks?archived=true",
      apiToken,
    );
    assert.equal(archivedResponse.status, 200);
    const archivedEntries = archivedResponse.body as Array<
      Record<string, unknown>
    >;
    assert.deepEqual(new Set(asked ?? []), new Set(["remote-owned"]));
    assert.deepEqual(
      archivedEntries.find((entry) => entry.id === "external-parent"),
      {
        id: "external-parent",
        host: null,
        parentId: null,
        title: null,
      },
    );
  });

  it("allows api tokens to read tasks, details, events, and status without host-scope filtering", async () => {
    assert.equal((await request(port, "/api/v1/tasks", hostToken)).status, 200);
    assert.equal(
      (await request(port, "/api/v1/tasks/remote-owned", hostToken)).status,
      200,
    );
    for (const suffix of ["/events", "/status"]) {
      assert.equal(
        (
          await request(
            port,
            `/api/v1/tasks/${store.rootTaskId}${suffix}`,
            hostToken,
          )
        ).status,
        200,
      );
      assert.equal(
        (await request(port, `/api/v1/tasks/remote-owned${suffix}`, hostToken))
          .status,
        200,
      );
      assert.equal(
        (
          await request(
            port,
            `/api/v1/tasks/remote-owned${suffix}`,
            otherHostToken,
          )
        ).status,
        200,
      );
    }
  });
});
