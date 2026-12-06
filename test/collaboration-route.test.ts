import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Store } from "../src/store/index.ts";
import { createTestRequestHandler as createRequestHandler } from "./fixtures.ts";
import { SseManager } from "../src/sse-manager.ts";
import type { TaskManager } from "../src/task/index.ts";
import { createTaskManager } from "../src/task/index.ts";
import { createLocalTaskOps } from "./fixtures.ts";
import { buildTaskCreatedSystemMessage } from "../src/task-created-message.ts";
import { mockBridgeStubs, waitFor } from "./fixtures.ts";
import type { ConfigOption } from "../src/types.ts";

function request(
  port: number,
  path: string,
  body: unknown,
  method = "POST",
): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        method,
        path,
        headers: { "Content-Type": "application/json" },
      },
      (res) => {
        let source = "";
        res.on("data", (chunk: Buffer) => (source += chunk.toString()));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            body: JSON.parse(source) as Record<string, unknown>,
          });
        });
      },
    );
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });
}

function get(
  port: number,
  path: string,
): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: "127.0.0.1", port, method: "GET", path },
      (res) => {
        let source = "";
        res.on("data", (chunk: Buffer) => (source += chunk.toString()));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            body: JSON.parse(source) as Record<string, unknown>,
          });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

describe("S3 collaboration write routes", () => {
  let store: Store;
  let tasks: TaskManager;
  let server: http.Server;
  let tmpDir: string;
  let port: number;
  let bridge: ReturnType<typeof mockBridgeStubs> & {
    newSession(): Promise<{
      sessionId: string;
      configOptions: ConfigOption[];
    }>;
    prompt(taskId: string, text: string): Promise<void>;
  };
  const broadcasts: Array<Record<string, unknown>> = [];
  const promptCalls: Array<{ taskId: string; text: string }> = [];

  beforeEach(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "webagent-collaboration-route-"));
    const publicDir = join(tmpDir, "public");
    mkdirSync(publicDir);
    writeFileSync(join(publicDir, "index.html"), "<h1>test</h1>");
    broadcasts.length = 0;
    promptCalls.length = 0;
    store = new Store(tmpDir);
    tasks = createTaskManager(store, tmpDir, tmpDir);
    tasks.setDeliveryStatusBroadcast((event) => {
      broadcasts.push(event);
    });
    let sequence = 0;
    bridge = {
      ...mockBridgeStubs(),
      async newSession() {
        sequence++;
        return { sessionId: `agent-${sequence}`, configOptions: [] };
      },
      async prompt(taskId: string, text: string) {
        promptCalls.push({ taskId, text });
      },
    };
    tasks.attachExecutionBridge(bridge);
    const taskOps = createLocalTaskOps({
      store,
      tasks,
      remote: {
        create: async () => {
          throw new Error("unexpected remote create");
        },
      },
      broadcastConfigUpdate: (event) => {
        broadcasts.push(event);
      },
    });
    const handler = createRequestHandler({
      attachmentSecret: Buffer.alloc(32, 7),
      sseManager: Object.assign(new SseManager(), {
        broadcast(event: { type: string; taskId?: string }) {
          broadcasts.push(event);
        },
        broadcastFeedEntry(entry: Record<string, unknown>) {
          broadcasts.push(entry);
        },
      }),
      store,
      tasks,
      taskOps,
      publicDir,
      dataDir: tmpDir,
      limits: { bash_output: 1_048_576, image_upload: 10_485_760 },
    });
    server = http.createServer(handler);
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    port = (server.address() as { port: number }).port;

    store.attachAgentSession(
      store.ensureRootTask(tmpDir).id,
      "test-agent",
      "agent-root",
    );
    store.createTask(
      "parent",
      tmpDir,
      "auto",
      "test-agent",
      "agent-parent",
      store.rootTaskId,
    );
    store.createTask(
      "sibling",
      tmpDir,
      "auto",
      "test-agent",
      "agent-sibling",
      "parent",
    );
    store.updateTaskTitle("parent", "parent");
    store.updateTaskTitle("sibling", "sibling");
    tasks.liveTasks.add("sibling");
  });

  afterEach(async () => {
    await new Promise<void>((resolve) =>
      server.close(() => {
        resolve();
      }),
    );
    store.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("creates a named child as an idle task without minting a message", async () => {
    const response = await request(port, "/api/v1/tasks", {
      parentId: "parent",
      cwd: tmpDir,
      title: "仅命名",
    });

    assert.equal(response.status, 201);
    const taskId = response.body.id as string;
    const task = store.getTask(taskId);
    assert.ok(task);
    assert.equal(task.title, "仅命名");
    assert.equal(task.workflow_status, "idle");
    // Naming is the whole request: no collaboration message is minted and no
    // prompt is submitted, so the child stays idle until the user sends one.
    assert.equal("brief" in task, false, "the brief column is gone");
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(
      promptCalls.filter((call) => call.taskId === taskId).length,
      0,
      "a briefless child must not be prompted",
    );
  });

  it("records the created child on the source task the same way the agent tool does", async () => {
    let configuredSession = 0;
    bridge.newSession = async () => ({
      sessionId: `configured-session-${++configuredSession}`,
      configOptions: [
        {
          type: "select" as const,
          id: "model",
          name: "Model",
          category: "model",
          currentValue: "inherited",
          options: [{ value: "inherited", name: "inherited" }],
        },
      ],
    });
    const response = await request(port, "/api/v1/tasks", {
      parentId: "parent",
      cwd: tmpDir,
      title: "usr-child",
    });
    assert.equal(response.status, 201);
    const userTaskId = response.body.id as string;

    const systemRows = () =>
      store.getEvents("parent").filter((row) => row.type === "system_message");
    const userRows = systemRows();
    assert.equal(userRows.length, 1);
    assert.equal(userRows[0].from_ref, "user");
    const userData = JSON.parse(userRows[0].data) as Record<string, unknown>;
    assert.equal(userData.kind, "task_created");
    assert.equal(userData.taskId, userTaskId);
    assert.equal(userData.taskTitle, "usr-child");
    assert.equal(userData.title, "Created task @usr-child");
    assert.match(String(userData.body), /^Task ID: /);
    assert.match(String(userData.body), /model: inherited/);
    assert.match(String(userData.body), /thinking: inherited/);
    const createdFeedIndex = broadcasts.findIndex((event: any) => {
      if (event.data?.type !== "system_message") return false;
      return JSON.parse(event.data.data).kind === "task_created";
    });
    assert.notEqual(
      createdFeedIndex,
      -1,
      "the created row must reach the feed",
    );
    const configIndex = broadcasts.findIndex(
      (event) =>
        event.type === "config_option_update" && event.taskId === userTaskId,
    );
    assert.ok(
      configIndex > createdFeedIndex,
      "the row broadcasts before config",
    );
    assert.equal(userData.cwd, tmpDir);

    // The agent path writes into the same stream through the same builder, so
    // both initiators produce one identical row shape.
    const host = createLocalTaskOps({
      store,
      tasks,
      remote: {
        create: async () => ({
          task: {
            id: "unexpected",
            title: null,
            agentId: "unexpected",
            cwd: tmpDir,
            model: null,
            thinking: null,
            parentId: null,
            workflowStatus: "idle" as const,
            source: "agent",
          },
        }),
      },
    });
    const parentLease = tasks.authority.leaseFor("parent");
    assert.ok(parentLease, "the parent task must have a generation");
    await host.create(
      {
        kind: "agent",
        taskId: "parent",
        agentId: "test-agent",
        generation: parentLease.generation,
      },
      {
        title: "agent-child",
        parentId: "parent",
        source: "agent",
        opId: null,
      },
    );

    const agentRow = systemRows().find((row) => row.from_ref === "agent");
    assert.ok(agentRow, "the agent path must still record its own row");
    const agentData = JSON.parse(agentRow.data) as Record<string, unknown>;
    assert.deepEqual(
      agentData,
      buildTaskCreatedSystemMessage({
        taskId: String(agentData.taskId),
        taskTitle: "agent-child",
        agentId: "test-agent",
        cwd: tmpDir,
        model: "inherited",
      }).data,
      "the agent row must be exactly what the shared builder produces",
    );
    assert.deepEqual(
      userData,
      buildTaskCreatedSystemMessage({
        taskId: userTaskId,
        taskTitle: "usr-child",
        agentId: "test-agent",
        cwd: tmpDir,
        model: "inherited",
      }).data,
      "the user row must be exactly what the shared builder produces",
    );
    assert.deepEqual(
      Object.keys(agentData).sort(),
      Object.keys(userData).sort(),
      "user- and agent-created rows must carry the same fields",
    );
    assert.equal(agentData.kind, userData.kind);
    assert.match(String(agentData.title), /^Created task @agent-child$/);
    assert.match(String(agentData.body), /model: inherited/);

    const feedPayloads = broadcasts
      .filter(
        (event: any) =>
          event.data?.type === "system_message" &&
          JSON.parse(event.data.data).kind === "task_created",
      )
      .map((event: any) => JSON.parse(event.data.data));
    assert.deepEqual(feedPayloads, [userData, agentData]);
    assert.deepEqual(
      Object.keys(feedPayloads[0]).sort(),
      Object.keys(feedPayloads[1]).sort(),
      "both initiators must publish the same row shape",
    );
  });

  it("rejects dot titles even when they are padded", async () => {
    for (const title of [" . ", " .. ", "\t.\t"]) {
      const response = await request(port, "/api/v1/tasks", {
        parentId: "parent",
        cwd: tmpDir,
        title,
      });
      assert.equal(response.status, 400, `"${title}" must be rejected`);
    }
  });

  it("normalizes a padded title so the stored name matches the recorded one", async () => {
    const response = await request(port, "/api/v1/tasks", {
      parentId: "parent",
      cwd: tmpDir,
      title: "  padded  ",
    });
    assert.equal(response.status, 201);
    const taskId = response.body.id as string;
    assert.equal(store.getTask(taskId)?.title, "padded");
    const row = store
      .getEvents("parent")
      .filter((event) => event.type === "system_message")
      .at(-1);
    assert.ok(row);
    const data = JSON.parse(row.data) as Record<string, unknown>;
    assert.equal(data.title, "Created task @padded");
    assert.equal(data.taskTitle, "padded");
  });

  it("records nothing for an untitled child", async () => {
    const before = broadcasts.filter(
      (event) => event.type === "system_message",
    ).length;
    const response = await request(port, "/api/v1/tasks", {
      parentId: "parent",
      cwd: tmpDir,
    });
    assert.equal(response.status, 201);
    const task = store.getTask(response.body.id as string);
    // The store names an untitled task after its own id, which is exactly why
    // the row cannot be built from the stored title.
    assert.equal(task?.title, task?.id);
    // "Created task @<uuid>" would name nothing, so an untitled create stays
    // silent; the task list is the record of it.
    assert.deepEqual(
      store.getEvents("parent").filter((row) => row.type === "system_message"),
      [],
    );
    assert.equal(
      broadcasts.filter((event) => event.type === "system_message").length,
      before,
    );
  });

  it("creates a titled task under Root when parentId is omitted [behavior proof]", async () => {
    const response = await request(port, "/api/v1/tasks", {
      cwd: tmpDir,
      title: "无父任务",
    });

    assert.equal(response.status, 201);
    assert.equal(response.body.parentId, store.rootTaskId);
  });

  it("creates a local collaboration delivery without trusting a client LCA", async () => {
    const response = await request(port, "/api/v1/tasks/parent/messages", {
      targetTaskId: "sibling",
      body: "请检查接口定义",
      lcaTaskId: "forged",
    });

    assert.equal(response.status, 202);
    assert.equal(typeof response.body.messageId, "string");
    assert.equal(typeof response.body.deliveryId, "string");
    const messageId = response.body.messageId as string;
    assert.deepEqual(store.listCollaborationProjections(messageId), [
      { task_id: "parent", role: "source" },
      { task_id: "sibling", role: "target" },
    ]);
    const deliveryId = response.body.deliveryId as string;
    await waitFor(
      () => store.getCollaborationDelivery(deliveryId)?.status === "delivered",
      { message: "expected the target delivery to submit" },
    );
    const delivery = store.getCollaborationDelivery(deliveryId);
    assert.ok(delivery);
    assert.equal(delivery.recipient_task_id, "sibling");
    assert.equal(delivery.status, "delivered");
    const feedEvents = broadcasts
      .filter((event: any) => event.data?.type === "system_message")
      .map((event: any) => ({
        taskId: event.feed,
        ...JSON.parse(event.data.data),
      }));
    assert.deepEqual(feedEvents.map((event) => event.taskId).sort(), [
      "parent",
      "sibling",
    ]);
    assert.deepEqual(
      feedEvents
        .filter((event) => event.kind === "collaboration")
        .map((event) => ({
          type: "system_message",
          taskId: event.taskId,
          kind: event.kind,
          messageId: "<message>",
          sourceTaskId: event.sourceTaskId,
          sourceLabel: event.sourceLabel,
          targetTaskId: event.targetTaskId,
          targetLabel: event.targetLabel,
          role: event.role,
          title: event.title,
          body: event.body,
          ...(event.deliveryStatus !== undefined
            ? { deliveryStatus: event.deliveryStatus }
            : {}),
        })),
      [
        {
          type: "system_message",
          taskId: "parent",
          kind: "collaboration",
          messageId: "<message>",
          sourceTaskId: "parent",
          sourceLabel: "parent",
          targetTaskId: "sibling",
          targetLabel: "sibling",
          role: "source",
          title: "@parent sent @sibling",
          body: "请检查接口定义",
          deliveryStatus: "queued",
        },
        {
          type: "system_message",
          taskId: "sibling",
          kind: "collaboration",
          messageId: "<message>",
          sourceTaskId: "parent",
          sourceLabel: "parent",
          targetTaskId: "sibling",
          targetLabel: "sibling",
          role: "target",
          title: "@parent sent @sibling",
          body: "请检查接口定义",
        },
      ],
      "both projections must announce the labels their title was built from",
    );
  });

  it("rejects a null collaboration body without a server error", async () => {
    const response = await request(port, "/api/v1/tasks/parent/messages", null);
    assert.equal(response.status, 400);
  });

  it("does not reject a maximum-length task title used as a source label", async () => {
    const response = await request(port, "/api/v1/tasks/parent/messages", {
      targetTaskId: "sibling",
      body: "valid title label",
      sourceLabel: "x".repeat(256),
    });
    assert.equal(response.status, 202);
  });

  it("rejects renaming a task to a live sibling title", async () => {
    store.createTask(
      "sibling2",
      tmpDir,
      "auto",
      "test-agent",
      "agent-sibling2",
      "parent",
    );
    store.updateTaskTitle("sibling2", "二号");
    const response = await request(
      port,
      "/api/v1/tasks/sibling/title",
      { value: "二号" },
      "PUT",
    );

    assert.equal(response.status, 400);
    assert.match(response.body.error as string, /already/);
    assert.equal(store.getTask("sibling")?.title, "sibling");
  });

  it("rejects invalid rename titles", async () => {
    for (const value of [".", "..", "a/b", "   "]) {
      const response = await request(
        port,
        "/api/v1/tasks/sibling/title",
        { value },
        "PUT",
      );
      assert.equal(response.status, 400, `value ${JSON.stringify(value)}`);
    }
    assert.equal(store.getTask("sibling")?.title, "sibling");
  });

  it("rejects creating a child with a duplicate sibling title", async () => {
    const response = await request(port, "/api/v1/tasks", {
      parentId: "parent",
      cwd: tmpDir,
      title: "sibling",
    });

    assert.equal(response.status, 400);
    assert.match(response.body.error as string, /already/);
  });

  it("maps a collaboration store failure to a 500 without crashing", async () => {
    const flakyStore = new Proxy(store, {
      get(target, prop, receiver) {
        if (prop === "createOrReplayCollaborationMessage") {
          return () => {
            throw new Error("injected store failure");
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const flakyHandler = createRequestHandler({
      attachmentSecret: Buffer.alloc(32, 7),
      sseManager: Object.assign(new SseManager(), {
        broadcast() {},
      }),
      store: flakyStore,
      tasks,
      publicDir: join(tmpDir, "public"),
      dataDir: tmpDir,
      limits: { bash_output: 1_048_576, image_upload: 10_485_760 },
    });
    const flakyServer = http.createServer(flakyHandler);
    await new Promise<void>((resolve) =>
      flakyServer.listen(0, "127.0.0.1", resolve),
    );
    const flakyPort = (flakyServer.address() as { port: number }).port;
    try {
      const response = await request(
        flakyPort,
        "/api/v1/tasks/parent/messages",
        {
          targetTaskId: "sibling",
          body: "投递失败也不得崩服",
        },
      );
      assert.equal(response.status, 500);
      assert.match(response.body.error as string, /injected store failure/);

      // The server must survive: a follow-up request still answers.
      const after = await request(flakyPort, "/api/v1/tasks/parent/messages", {
        targetTaskId: "sibling",
        body: "第二次请求",
      });
      assert.equal(after.status, 500);
    } finally {
      await new Promise<void>((resolve) =>
        flakyServer.close(() => {
          resolve();
        }),
      );
    }
  });

  it("returns 503 before reading body when tasks manager is absent on collaboration message and bridge/reload", async () => {
    const bodyReads: string[] = [];
    const headlessHandler = createRequestHandler({
      attachmentSecret: Buffer.alloc(32, 7),
      sseManager: Object.assign(new SseManager(), { broadcast() {} }),
      store,
      publicDir: join(tmpDir, "public"),
      dataDir: tmpDir,
      limits: { bash_output: 1_048_576, image_upload: 10_485_760 },
      onRequestBodyReadStart: (url) => bodyReads.push(url),
    });
    const headlessServer = http.createServer(headlessHandler);
    await new Promise<void>((resolve) =>
      headlessServer.listen(0, "127.0.0.1", resolve),
    );
    const headlessPort = (headlessServer.address() as { port: number }).port;
    const postRaw = (path: string, raw: string) =>
      new Promise<{ status: number; body: Record<string, unknown> }>(
        (resolve, reject) => {
          const req = http.request(
            {
              hostname: "127.0.0.1",
              port: headlessPort,
              path,
              method: "POST",
              headers: { "Content-Type": "application/json" },
            },
            (res) => {
              let data = "";
              res.on("data", (c) => (data += c));
              res.on("end", () => {
                resolve({
                  status: res.statusCode ?? 0,
                  body: JSON.parse(data) as Record<string, unknown>,
                });
              });
            },
          );
          req.on("error", reject);
          req.write(raw);
          req.end();
        },
      );
    try {
      const collabRes = await postRaw(
        "/api/v1/tasks/parent/messages",
        "{invalid json",
      );
      assert.equal(collabRes.status, 503);
      const reloadRes = await postRaw("/api/v1/agents/reload", "{invalid json");
      assert.equal(reloadRes.status, 503);
      assert.deepEqual(bodyReads, []);
    } finally {
      await new Promise<void>((resolve) =>
        headlessServer.close(() => {
          resolve();
        }),
      );
    }
  });

  it("keeps commit -> 202 -> drain atomic per ready body across concurrent collaboration requests", async () => {
    const { EventEmitter } = await import("node:events");
    const order: string[] = [];
    const origCreate = store.createOrReplayCollaborationMessage.bind(store);
    const origDrain = tasks.drainCollaborationDeliveries.bind(tasks);
    let drainSeq = 0;
    store.createOrReplayCollaborationMessage = (input) => {
      order.push(`commit:${input.body}`);
      return origCreate(input);
    };
    tasks.drainCollaborationDeliveries = (targetTaskId, providedBridge) => {
      drainSeq += 1;
      order.push(`drain:${drainSeq}`);
      return origDrain(targetTaskId, providedBridge);
    };
    let readStartCount = 0;
    let resolveBothReading!: () => void;
    const bothReading = new Promise<void>((resolve) => {
      resolveBothReading = resolve;
    });
    try {
      const handler = createRequestHandler({
        attachmentSecret: Buffer.alloc(32, 7),
        sseManager: Object.assign(new SseManager(), { broadcast() {} }),
        store,
        tasks,
        publicDir: join(tmpDir, "public"),
        dataDir: tmpDir,
        limits: { bash_output: 1_048_576, image_upload: 10_485_760 },
        onRequestBodyReadStart: () => {
          readStartCount += 1;
          if (readStartCount === 2) resolveBothReading();
        },
      });
      const makeReqRes = (label: string) => {
        const req = Object.assign(new EventEmitter(), {
          method: "POST",
          url: "/api/v1/tasks/parent/messages",
          headers: {},
          headersDistinct: {},
        }) as any;
        let status = 0;
        const res = Object.assign(new EventEmitter(), {
          writableEnded: false,
          setHeader() {},
          writeHead(s: number) {
            status = s;
          },
          end() {
            this.writableEnded = true;
            order.push(`202:${label}:${status}`);
          },
        }) as any;
        return { req, res };
      };
      const a = makeReqRes("A");
      const b = makeReqRes("B");
      const pA = handler(a.req, a.res);
      const pB = handler(b.req, b.res);
      await bothReading;

      a.req.emit(
        "data",
        Buffer.from(JSON.stringify({ targetTaskId: "sibling", body: "A" })),
      );
      a.req.emit("end");
      b.req.emit(
        "data",
        Buffer.from(JSON.stringify({ targetTaskId: "sibling", body: "B" })),
      );
      b.req.emit("end");

      await Promise.all([pA, pB]);
      assert.deepEqual(order, [
        "commit:A",
        "202:A:202",
        "drain:1",
        "commit:B",
        "202:B:202",
        "drain:2",
      ]);
    } finally {
      store.createOrReplayCollaborationMessage = origCreate;
      tasks.drainCollaborationDeliveries = origDrain;
    }
  });

  it("rejects a target that is not the source's parent or direct child [behavior proof]", async () => {
    store.createTask(
      "other-parent",
      tmpDir,
      "auto",
      "test-agent",
      "agent-other-parent",
      store.rootTaskId,
    );
    store.createTask(
      "other",
      tmpDir,
      "auto",
      "test-agent",
      "agent-other",
      "other-parent",
    );
    store.updateTaskTitle("other-parent", "other parent");
    store.updateTaskTitle("other", "other");
    tasks.liveTasks.add("other");

    for (const targetTaskId of ["other", "other-parent", store.rootTaskId]) {
      const response = await request(port, "/api/v1/tasks/parent/messages", {
        targetTaskId,
        body: "跨树派活",
      });
      if (targetTaskId === store.rootTaskId) {
        // Root is parent's parent: allowed.
        assert.equal(response.status, 202, targetTaskId);
        continue;
      }
      assert.equal(response.status, 403, targetTaskId);
      assert.equal(response.body.code, "target_not_allowed");
    }
    const otherEvents = await get(port, "/api/v1/tasks/other/events");
    assert.equal(
      JSON.stringify(otherEvents.body).includes("跨树派活"),
      false,
      "a rejected send writes nothing to the target",
    );

    // A direct child is still reachable.
    const child = await request(port, "/api/v1/tasks/parent/messages", {
      targetTaskId: "sibling",
      body: "派活",
    });
    assert.equal(child.status, 202);
  });

  it("rejects sending a task a message addressed to itself", async () => {
    const response = await request(port, "/api/v1/tasks/parent/messages", {
      targetTaskId: "parent",
      body: "self",
    });

    assert.equal(response.status, 400);
    assert.equal(response.body.error, "Source and target task must differ");
  });

  it("attaches the sender's delivery status at egress and never writes it back", async () => {
    store.createCollaborationMessage({
      id: "egress-message",
      deliveryId: "egress-delivery",
      sourceTaskId: "parent",
      directTargetTaskId: "sibling",
      sourceActor: "user",
      body: "egress",
    });
    const read = async () => {
      const response = await get(port, "/api/v1/tasks/parent/events");
      assert.equal(response.status, 200);
      const events = response.body.events as Array<{
        data: {
          type: string;
          data: string;
        };
      }>;
      const row = events.find((event) => {
        if (event.data.type !== "system_message") return false;
        return (
          (JSON.parse(event.data.data) as { messageId?: string }).messageId ===
          "egress-message"
        );
      })?.data;
      assert.ok(row);
      return JSON.parse(row.data) as {
        deliveryStatus?: string;
        deliveredAt?: string;
      };
    };

    const queued = await read();
    assert.equal(queued.deliveryStatus, "queued");
    assert.equal(queued.deliveredAt, undefined);

    // Handing the batch to the recipient's agent is the delivery.
    store.claimQueuedDeliveries("sibling");
    const deliveredAtMs =
      store.getCollaborationDelivery("egress-delivery")?.delivered_at;
    assert.equal(typeof deliveredAtMs, "number");

    const delivered = await read();
    assert.equal(delivered.deliveryStatus, "delivered");
    assert.equal(
      delivered.deliveredAt,
      new Date(deliveredAtMs as number).toISOString(),
    );
    // Egress derives the mark; the stored event is untouched.
    const stored = store
      .getEvents("parent")
      .find((event) => event.data.includes("egress-message"))!;
    assert.equal(
      "deliveryStatus" in (JSON.parse(stored.data) as Record<string, unknown>),
      false,
    );
  });
});
