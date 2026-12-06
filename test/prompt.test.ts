import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import http from "node:http";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Store } from "../src/store/index.ts";
import type { TaskManager } from "../src/task/index.ts";
import { createTaskManager } from "../src/task/index.ts";
import { createTestRequestHandler as createRequestHandler } from "./fixtures.ts";
import { createLocalTaskOps } from "./fixtures.ts";
import { getLogLevel, setLogLevel, setLogSink } from "../src/log.ts";
import type { ConfigOption, AgentEvent } from "../src/types.ts";
import { mockBridgeStubs } from "./fixtures.ts";

function makeRequest(
  port: number,
  method: string,
  path: string,
  body?: string,
  extraHeaders?: Record<string, string>,
): Promise<{
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path,
        method,
        headers: { "Content-Type": "application/json", ...extraHeaders },
      },
      (res) => {
        let data = "";
        res.on("data", (chunk: Buffer) => (data += chunk.toString()));
        res.on("end", () => {
          resolve({
            status: res.statusCode!,
            headers: res.headers,
            body: data,
          });
        });
      },
    );
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

function createMockBridge() {
  const configOptions: ConfigOption[] = [
    {
      type: "select",
      id: "model",
      name: "Model",
      currentValue: "claude-sonnet",
      options: [{ value: "claude-sonnet", name: "Sonnet" }],
    },
    {
      type: "select",
      id: "mode",
      name: "Mode",
      currentValue: "agent",
      options: [{ value: "agent", name: "Agent" }],
    },
  ];
  let idCounter = 0;
  let lastPromptArgs: {
    taskId: string;
    text: string;
    attachments?: unknown[];
  } | null = null;
  return {
    ...mockBridgeStubs(),
    newSession: async (_cwd: string) => {
      idCounter++;
      return { sessionId: `mock-task-${idCounter}`, configOptions: [] };
    },
    loadSession: async (_taskId: string, _cwd: string) => ({
      taskId: _taskId,
      configOptions,
    }),
    setConfigOption: async (
      _taskId: string,
      configId: string,
      value: string | boolean,
    ) => {
      return configOptions.map((opt) =>
        opt.id === configId && "options" in opt && typeof value === "string"
          ? { ...opt, currentValue: value }
          : opt,
      );
    },
    cancel: async () => {},
    prompt: async (taskId: string, text: string, attachments?: unknown[]) => {
      lastPromptArgs = { taskId, text, attachments };
    },
    resolvePermission: async () => {},
    denyPermission: async () => {},
    get lastPromptArgs() {
      return lastPromptArgs;
    },
    resetPromptArgs() {
      lastPromptArgs = null;
    },
  };
}

describe("Prompt REST API", () => {
  let store: Store;
  let tasks: TaskManager;
  let tmpDir: string;
  let publicDir: string;
  let server: http.Server;
  let port: number;
  let mockBridge: ReturnType<typeof createMockBridge>;
  let broadcastEvents: AgentEvent[];

  beforeEach(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "webagent-prompt-"));
    publicDir = join(tmpDir, "public");
    mkdirSync(publicDir);
    writeFileSync(join(publicDir, "index.html"), "<h1>Test</h1>");

    store = new Store(join(tmpDir, "test.db"));
    tasks = createTaskManager(store, tmpDir, tmpDir);
    mockBridge = createMockBridge();
    tasks.attachExecutionBridge(mockBridge);
    broadcastEvents = [];

    const handler = createRequestHandler({
      attachmentSecret: Buffer.alloc(32, 7),
      store,
      tasks,
      taskOps: createLocalTaskOps({ store, tasks }),
      publicDir,
      dataDir: tmpDir,
      limits: { bash_output: 1024, image_upload: 1024, cancel_timeout: 10000 },
      sseManager: {
        broadcast: (event: AgentEvent) => broadcastEvents.push(event),
      } as any,
    });
    server = http.createServer(handler);
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    port = (server.address() as { port: number }).port;
  });

  afterEach(async () => {
    setLogSink(null);
    await new Promise<void>((resolve) =>
      server.close(() => {
        resolve();
      }),
    );
    tasks.dispose();
    store.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  async function captureWarnLogs(work: () => Promise<void>): Promise<string[]> {
    const prevLevel = getLogLevel();
    const logs: string[] = [];
    setLogLevel("warn");
    setLogSink((_stream, line) => {
      logs.push(line);
    });
    try {
      await work();
      return logs;
    } finally {
      setLogSink(null);
      setLogLevel(prevLevel);
    }
  }

  async function createTask(): Promise<string> {
    const res = await makeRequest(
      port,
      "POST",
      "/api/v1/tasks",
      JSON.stringify({ cwd: tmpDir }),
    );
    return JSON.parse(res.body).id;
  }

  describe("POST /api/v1/tasks/:id/prompt", () => {
    it("accepts a prompt and returns 202", async () => {
      const taskId = await createTask();
      const res = await makeRequest(
        port,
        "POST",
        `/api/v1/tasks/${taskId}/prompt`,
        JSON.stringify({ text: "hello" }),
      );
      assert.equal(res.status, 202);
      assert.deepEqual(JSON.parse(res.body), { status: "accepted" });
    });

    it("calls bridge.prompt with correct args", async () => {
      const taskId = await createTask();
      await makeRequest(
        port,
        "POST",
        `/api/v1/tasks/${taskId}/prompt`,
        JSON.stringify({ text: "hello world" }),
      );
      assert.equal(mockBridge.lastPromptArgs!.taskId, taskId);
      assert.equal(mockBridge.lastPromptArgs!.text, "hello world");
    });

    it("does not arm a directed obligation for a user-started turn", async () => {
      // Only a direct parent dispatch arms. A user prompt starts a turn but
      // affects no obligation edge, whether the Task is agent- or user-created.
      store.createTask(
        "prompt-parent",
        tmpDir,
        "agent",
        "test-agent",
        "agent-prompt-parent",
      );
      const agentTaskId = "agent-created";
      store.createTask(
        agentTaskId,
        tmpDir,
        "agent",
        "test-agent",
        `agent-${agentTaskId}`,
        "prompt-parent",
      );
      const userTaskId = await createTask();

      let releasePrompt!: () => void;
      const promptGate = new Promise<void>((resolve) => {
        releasePrompt = resolve;
      });
      mockBridge.prompt = async () => {
        await promptGate;
      };
      try {
        const agentRes = await makeRequest(
          port,
          "POST",
          `/api/v1/tasks/${agentTaskId}/prompt`,
          JSON.stringify({ text: "do the delegated work" }),
        );
        const userRes = await makeRequest(
          port,
          "POST",
          `/api/v1/tasks/${userTaskId}/prompt`,
          JSON.stringify({ text: "hello from the user" }),
        );

        assert.equal(agentRes.status, 202);
        assert.equal(userRes.status, 202);
        // Mutation evidence: arming on the prompt route (the pre-change
        // behaviour) puts an active obligation on this parent edge.
        assert.equal(
          tasks.hasOpenObligation("prompt-parent", agentTaskId),
          false,
        );
      } finally {
        releasePrompt();
      }
    });

    it("stores and broadcasts raw agent slash text but sends the canonical command to the bridge", async () => {
      const taskId = await createTask();
      tasks.updateAgentCommands(taskId, [
        {
          name: "compact",
          description: "Compact conversation",
          input: { hint: "focus instructions" },
        },
      ]);
      broadcastEvents = [];

      const res = await makeRequest(
        port,
        "POST",
        `/api/v1/tasks/${taskId}/prompt`,
        JSON.stringify({ text: "//COMPACT  unresolved work" }),
      );

      assert.equal(res.status, 202);
      assert.equal(
        mockBridge.lastPromptArgs!.text,
        "/compact  unresolved work",
      );
      const stored = store
        .getEvents(taskId)
        .find((event) => event.type === "user_message");
      assert.ok(stored);
      assert.equal(JSON.parse(stored.data).text, "//COMPACT  unresolved work");
      const broadcast = broadcastEvents.find(
        (event: any) => event.data?.type === "user_message",
      ) as any;
      assert.equal(
        broadcast ? JSON.parse(broadcast.data.data).text : null,
        "//COMPACT  unresolved work",
      );
    });

    it("rejects an unavailable agent command before prompt side effects", async () => {
      const taskId = await createTask();
      tasks.updateAgentCommands(taskId, [
        { name: "context", description: "Show context usage" },
      ]);
      broadcastEvents = [];

      const res = await makeRequest(
        port,
        "POST",
        `/api/v1/tasks/${taskId}/prompt`,
        JSON.stringify({ text: "//compact now" }),
      );

      assert.equal(res.status, 422);
      assert.deepEqual(JSON.parse(res.body), {
        error: "Unknown command",
        command: "//compact",
        prefix: "//",
      });
      assert.equal(mockBridge.lastPromptArgs, null);
      assert.deepEqual(store.getEvents(taskId), []);
      assert.deepEqual(broadcastEvents, []);
      assert.equal(tasks.activePrompts.has(taskId), false);
    });

    it("preserves attachments while canonicalizing agent slash text", async () => {
      const taskId = await createTask();
      tasks.updateAgentCommands(taskId, [
        { name: "context", description: "Show context usage" },
      ]);
      const attachments = [
        {
          kind: "file" as const,
          attachmentId: "missing-file",
          displayName: "notes.txt",
          mimeType: "text/plain",
        },
      ];

      const res = await makeRequest(
        port,
        "POST",
        `/api/v1/tasks/${taskId}/prompt`,
        JSON.stringify({ text: "//CONTEXT", attachments }),
      );

      assert.equal(res.status, 202);
      assert.equal(mockBridge.lastPromptArgs!.text, "/context");
      assert.deepEqual(mockBridge.lastPromptArgs!.attachments, attachments);
    });

    it("stores user_message event", async () => {
      const taskId = await createTask();
      await makeRequest(
        port,
        "POST",
        `/api/v1/tasks/${taskId}/prompt`,
        JSON.stringify({ text: "hello" }),
      );
      const events = store.getEvents(taskId);
      const userMsg = events.find((e) => e.type === "user_message");
      assert.ok(userMsg);
      assert.equal(JSON.parse(userMsg.data).text, "hello");
    });

    it("flushes unsolicited Main output before storing the next user turn", async () => {
      const taskId = await createTask();
      tasks.appendAssistant(taskId, "background agent completed");

      await makeRequest(
        port,
        "POST",
        `/api/v1/tasks/${taskId}/prompt`,
        JSON.stringify({ text: "next question" }),
      );

      const stored = store.getEvents(taskId);
      assert.deepEqual(
        stored.map((event) => event.type),
        ["assistant_message", "user_message"],
      );
      assert.equal(
        JSON.parse(stored[0].data).text,
        "background agent completed",
      );
      assert.equal(JSON.parse(stored[1].data).text, "next question");
    });

    it("broadcasts user_message event", async () => {
      const taskId = await createTask();
      broadcastEvents = [];
      await makeRequest(
        port,
        "POST",
        `/api/v1/tasks/${taskId}/prompt`,
        JSON.stringify({ text: "hello" }),
      );
      const userMsg = broadcastEvents.find(
        (e: any) => e.data?.type === "user_message",
      );
      assert.ok(userMsg);
    });

    it("assigns a client operation id when the prompt omits one", async () => {
      const taskId = await createTask();
      broadcastEvents = [];
      await makeRequest(
        port,
        "POST",
        `/api/v1/tasks/${taskId}/prompt`,
        JSON.stringify({ text: "hello" }),
      );

      const stored = store
        .getEvents(taskId)
        .find((event) => event.type === "user_message");
      assert.ok(stored);
      const storedOpId = JSON.parse(stored.data).clientOpId;
      const broadcast = broadcastEvents.find(
        (event: any) => event.data?.type === "user_message",
      ) as any;
      const broadcastOpId = broadcast
        ? JSON.parse(broadcast.data.data).clientOpId
        : undefined;

      assert.equal(typeof storedOpId, "string");
      assert.ok(storedOpId.length > 0);
      assert.equal(broadcastOpId, storedOpId);
    });

    it("updates last_active_at", async () => {
      const taskId = await createTask();
      const before = store.getTask(taskId)!.last_active_at;
      // Small delay to ensure timestamp difference
      await new Promise((r) => setTimeout(r, 10));
      await makeRequest(
        port,
        "POST",
        `/api/v1/tasks/${taskId}/prompt`,
        JSON.stringify({ text: "hello" }),
      );
      const after = store.getTask(taskId)!.last_active_at;
      assert.ok(after >= before);
    });

    it("touches recent path on prompt", async () => {
      const taskId = await createTask();
      assert.equal(store.listRecentPaths().length, 0);
      await makeRequest(
        port,
        "POST",
        `/api/v1/tasks/${taskId}/prompt`,
        JSON.stringify({ text: "hello" }),
      );
      const paths = store.listRecentPaths();
      assert.equal(paths.length, 1);
      assert.equal(paths[0].cwd, tmpDir);
    });

    it("marks task as active prompt", async () => {
      const taskId = await createTask();
      // Mock prompt that doesn't resolve immediately
      mockBridge.prompt = async () => {
        // Check that activePrompts was set before prompt completes
        assert.ok(tasks.activePrompts.has(taskId));
      };
      await makeRequest(
        port,
        "POST",
        `/api/v1/tasks/${taskId}/prompt`,
        JSON.stringify({ text: "hello" }),
      );
    });

    it("returns 409 when task is busy with agent", async () => {
      const taskId = await createTask();
      tasks.activePrompts.add(taskId);
      const res = await makeRequest(
        port,
        "POST",
        `/api/v1/tasks/${taskId}/prompt`,
        JSON.stringify({ text: "hello" }),
      );
      assert.equal(res.status, 409);
      const body = JSON.parse(res.body);
      assert.equal(body.error, "Task is busy");
      assert.equal(body.busyKind, "agent");
    });

    /**
     * Park the restore a cold read starts: this process holds no live session
     * for the task, so the next use begins one, and it stays in flight until
     * the test releases it. `started` resolves once the restore occupies the
     * task, which is the moment a write has to wait instead of reporting it as
     * busy.
     */
    function parkRestore(taskId: string) {
      tasks.liveTasks.delete(taskId);
      let loads = 0;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let loaded = false;
      const originalLoad = mockBridge.loadSession;
      mockBridge.loadSession = async (id: string, cwd: string) => {
        loads++;
        await gate;
        const result = await originalLoad(id, cwd);
        loaded = true;
        return result;
      };
      const restore = tasks.ensureTaskLive(taskId);
      const started = (async () => {
        while (!tasks.restoringTasks.has(taskId)) {
          await new Promise((resolve) => setTimeout(resolve, 1));
        }
        return () => restore;
      })();
      return {
        started,
        release,
        settle: () => restore,
        loadCount: () => loads,
        restoreLoaded: () => loaded,
      };
    }

    it("waits for the restore a read started instead of refusing the prompt", async () => {
      const taskId = await createTask();
      const parked = parkRestore(taskId);
      await parked.started;

      let status: number | null = null;
      const promptPromise = makeRequest(
        port,
        "POST",
        `/api/v1/tasks/${taskId}/prompt`,
        JSON.stringify({ text: "hello" }),
      ).then((res) => {
        status = res.status;
        return res;
      });

      // The prompt reaches the server while the restore is still in flight.
      // Answering now would be a 409 "Task is busy".
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(status, null, "the prompt waited for the in-flight restore");

      parked.release();
      const res = await promptPromise;
      assert.equal(res.status, 202, `prompt accepted: ${res.body}`);
      await parked.settle();
      assert.equal(
        parked.loadCount(),
        1,
        "the restore is shared, not repeated",
      );
      assert.equal(mockBridge.lastPromptArgs?.text, "hello");
      assert.equal(tasks.getBusyKind(taskId), null);
    });

    it("waits for the restore before writing a config option", async () => {
      const taskId = await createTask();
      const parked = parkRestore(taskId);
      await parked.started;
      // A config write goes into the ACP session, so it can only be applied
      // once the restore has loaded that session.
      let wroteIntoRestoredSession: boolean | null = null;
      const originalSetConfig = mockBridge.setConfigOption;
      mockBridge.setConfigOption = async (
        id: string,
        configId: string,
        value: string | boolean,
      ) => {
        wroteIntoRestoredSession = parked.restoreLoaded();
        return originalSetConfig(id, configId, value);
      };

      let status: number | null = null;
      const putPromise = makeRequest(
        port,
        "PUT",
        `/api/v1/tasks/${taskId}/config/model`,
        JSON.stringify({ value: "claude-opus" }),
      ).then((res) => {
        status = res.status;
        return res;
      });

      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(status, null, "the write waited for the restore");

      parked.release();
      const res = await putPromise;
      assert.equal(res.status, 200, `config applied: ${res.body}`);
      await parked.settle();
      assert.equal(parked.loadCount(), 1);
      assert.equal(
        wroteIntoRestoredSession,
        true,
        "the config was written into the restored session",
      );
    });

    it("logs prompt rejects that happen before user_message is saved", async () => {
      const taskId = await createTask();
      tasks.activePrompts.add(taskId);

      const logs = await captureWarnLogs(async () => {
        const res = await makeRequest(
          port,
          "POST",
          `/api/v1/tasks/${taskId}/prompt`,
          JSON.stringify({ text: "hello" }),
          { "X-Client-Op-Id": "op-busy" },
        );
        assert.equal(res.status, 409);
      });

      const line = logs.find((l) => l.includes("[routes.prompt]"));
      assert.ok(line, `expected prompt reject log, got: ${logs.join(" | ")}`);
      assert.match(line, /rejected before save/);
      assert.match(line, /"status":409/);
      assert.match(line, /"reason":"task_busy"/);
      assert.match(line, /"busyKind":"agent"/);
      assert.match(line, /"opId":"op-busy"/);
      assert.doesNotMatch(line, /hello/);
    });

    it("logs resume failures before user_message is saved", async () => {
      const taskId = await createTask();
      tasks.liveTasks.delete(taskId);
      mockBridge.loadSession = async () => {
        throw new Error("resume exploded");
      };

      const logs = await captureWarnLogs(async () => {
        const res = await makeRequest(
          port,
          "POST",
          `/api/v1/tasks/${taskId}/prompt`,
          JSON.stringify({ text: "lockscreen send" }),
          { "X-Client-Op-Id": "op-resume" },
        );
        assert.equal(res.status, 500);
      });

      const events = store.getEvents(taskId);
      assert.equal(
        events.some((e) => e.type === "user_message"),
        false,
      );
      const line = logs.find((l) => l.includes("[routes.prompt]"));
      assert.ok(line, `expected prompt reject log, got: ${logs.join(" | ")}`);
      assert.match(line, /rejected before save/);
      assert.match(line, /"status":500/);
      assert.match(line, /"reason":"resume_failed"/);
      assert.match(line, /"opId":"op-resume"/);
      assert.match(line, /resume exploded/);
      assert.doesNotMatch(line, /lockscreen send/);
    });

    it("returns 409 when task is busy with bash", async () => {
      const taskId = await createTask();
      const fakeProc = new EventEmitter() as any;
      fakeProc.pid = 1;
      fakeProc.kill = () => true;
      fakeProc.stdout = new EventEmitter();
      fakeProc.stderr = new EventEmitter();
      tasks.runningBashProcs.set(taskId, fakeProc);
      const res = await makeRequest(
        port,
        "POST",
        `/api/v1/tasks/${taskId}/prompt`,
        JSON.stringify({ text: "hello" }),
      );
      assert.equal(res.status, 409);
      assert.equal(JSON.parse(res.body).busyKind, "bash");
    });

    it("returns 404 for unknown task", async () => {
      const res = await makeRequest(
        port,
        "POST",
        "/api/v1/tasks/nonexistent/prompt",
        JSON.stringify({ text: "hello" }),
      );
      assert.equal(res.status, 404);
    });

    it("returns 400 for missing text", async () => {
      const taskId = await createTask();
      const res = await makeRequest(
        port,
        "POST",
        `/api/v1/tasks/${taskId}/prompt`,
        JSON.stringify({}),
      );
      assert.equal(res.status, 400);
    });

    it("returns 400 for invalid JSON", async () => {
      const taskId = await createTask();
      const res = await makeRequest(
        port,
        "POST",
        `/api/v1/tasks/${taskId}/prompt`,
        "not json",
      );
      assert.equal(res.status, 400);
    });

    it("returns 503 when bridge is not ready", async () => {
      const handler = createRequestHandler({
        attachmentSecret: Buffer.alloc(32, 7),
        store,
        tasks: createTaskManager(store, tmpDir, tmpDir),
        publicDir,
        dataDir: tmpDir,
        limits: { bash_output: 1024, image_upload: 1024 },
        sseManager: { broadcast() {} } as any,
      });
      const srv = http.createServer(handler);
      await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
      const p = (srv.address() as { port: number }).port;
      const taskId = await createTask();
      const res = await makeRequest(
        p,
        "POST",
        `/api/v1/tasks/${taskId}/prompt`,
        JSON.stringify({ text: "hello" }),
      );
      assert.equal(res.status, 503);
      await new Promise<void>((r) =>
        srv.close(() => {
          r();
        }),
      );
    });

    it("accepts attachments alongside text", async () => {
      const taskId = await createTask();
      const att = {
        kind: "image",
        attachmentId: "a1",
        displayName: "tiny.png",
        mimeType: "image/png",
      };
      const res = await makeRequest(
        port,
        "POST",
        `/api/v1/tasks/${taskId}/prompt`,
        JSON.stringify({
          text: "describe this",
          attachments: [att],
        }),
      );
      assert.equal(res.status, 202);
      assert.deepEqual(mockBridge.lastPromptArgs?.attachments, [att]);
    });

    // Regression guard for the slice-4 user_message rendering bug:
    // routes.ts must enrich storedAttachments with a server-derived
    // `path` field so the frontend renderer can mount <img>/<a>. Slice 4
    // dropped this field, downgrading attachments to a [kind: name] text
    // marker. Re-introducing it would silently break image preview on
    // both the main app and share viewer. See test/render-event.test.ts
    // for the renderer-level guard and docs/uploads.md for the contract.
    it("stored user_message.attachments includes server-derived path", async () => {
      const taskId = await createTask();
      // Pre-populate an attachment row as if upload had succeeded.
      const dir = join(tmpDir, "tasks", taskId, "attachments");
      mkdirSync(dir, { recursive: true });
      const realpath = join(dir, "att-X.png");
      writeFileSync(realpath, Buffer.from("PNG"));
      store.insertAttachment({
        id: "att-X",
        taskId,
        kind: "image",
        name: "tiny.png",
        mime: "image/png",
        size: 3,
        realpath,
        width: 320,
        height: 240,
      });

      const res = await makeRequest(
        port,
        "POST",
        `/api/v1/tasks/${taskId}/prompt`,
        JSON.stringify({
          text: "describe",
          attachments: [
            {
              kind: "image",
              attachmentId: "att-X",
              displayName: "tiny.png",
              mimeType: "image/png",
            },
          ],
        }),
      );
      assert.equal(res.status, 202);

      const events = store.getEvents(taskId);
      const userMsg = events.find((e) => e.type === "user_message");
      assert.ok(userMsg);
      const data = JSON.parse(userMsg.data) as {
        attachments?: Array<{ path?: string; width?: number; height?: number }>;
      };
      assert.ok(data.attachments?.[0]);
      assert.equal(
        data.attachments[0].path,
        `/api/v1/tasks/${taskId}/attachments/att-X.png`,
      );
      assert.equal(data.attachments[0].width, 320);
      assert.equal(data.attachments[0].height, 240);
    });

    it("drops attachment refs whose row is missing (defense)", async () => {
      const taskId = await createTask();
      const res = await makeRequest(
        port,
        "POST",
        `/api/v1/tasks/${taskId}/prompt`,
        JSON.stringify({
          text: "x",
          attachments: [
            {
              kind: "image",
              attachmentId: "ghost",
              displayName: "ghost.png",
              mimeType: "image/png",
            },
          ],
        }),
      );
      assert.equal(res.status, 202);
      const events = store.getEvents(taskId);
      const userMsg = events.find((e) => e.type === "user_message");
      const data = JSON.parse(userMsg!.data) as {
        attachments?: unknown[];
      };
      // No attachments field at all when all refs failed lookup.
      assert.equal(data.attachments, undefined);
    });

    it("rejects attachments smuggling uri/data/path", async () => {
      const taskId = await createTask();
      const res = await makeRequest(
        port,
        "POST",
        `/api/v1/tasks/${taskId}/prompt`,
        JSON.stringify({
          text: "x",
          attachments: [
            {
              kind: "image",
              attachmentId: "a1",
              displayName: "x.png",
              mimeType: "image/png",
              path: "/etc/passwd",
            },
          ],
        }),
      );
      assert.equal(res.status, 400);
    });

    it("rejects client-supplied attachment dimensions", async () => {
      const taskId = await createTask();
      const res = await makeRequest(
        port,
        "POST",
        `/api/v1/tasks/${taskId}/prompt`,
        JSON.stringify({
          text: "x",
          attachments: [
            {
              kind: "image",
              attachmentId: "a1",
              displayName: "x.png",
              mimeType: "image/png",
              width: 999,
              height: 999,
            },
          ],
        }),
      );
      assert.equal(res.status, 400);
    });

    it("replays the first 202 response without starting a second turn when X-Client-Op-Id is resent", async () => {
      const taskId = await createTask();
      let promptCount = 0;
      const origPrompt = mockBridge.prompt;
      mockBridge.prompt = (async (...args: unknown[]) => {
        promptCount++;
        return (origPrompt as (...a: unknown[]) => Promise<unknown>).apply(
          mockBridge,
          args,
        );
      }) as typeof mockBridge.prompt;

      const headers = { "X-Client-Op-Id": "op-prompt-1" };
      const res1 = await makeRequest(
        port,
        "POST",
        `/api/v1/tasks/${taskId}/prompt`,
        JSON.stringify({ text: "hello" }),
        headers,
      );
      assert.equal(res1.status, 202);
      // Wait for task to go idle again
      await new Promise((r) => setTimeout(r, 10));

      const res2 = await makeRequest(
        port,
        "POST",
        `/api/v1/tasks/${taskId}/prompt`,
        JSON.stringify({ text: "hello" }),
        headers,
      );
      assert.equal(res2.status, 202);
      assert.equal(res2.body, res1.body);
      assert.equal(promptCount, 1);
    });

    it("writes prompt 400 response before releasing reservation in finally [ordering proof]", async () => {
      const taskId = await createTask();
      const order: string[] = [];
      const origRelease = tasks.releasePromptSubmission.bind(tasks);
      tasks.releasePromptSubmission = (...args) => {
        order.push("release");
        origRelease(...args);
      };
      try {
        let resolveReadStart!: () => void;
        const readStarted = new Promise<void>((resolve) => {
          resolveReadStart = resolve;
        });
        const handler = createRequestHandler({
          attachmentSecret: Buffer.alloc(32, 7),
          store,
          tasks,
          publicDir,
          dataDir: tmpDir,
          limits: { bash_output: 1024, image_upload: 1024 },
          sseManager: { broadcast() {} } as any,
          onRequestBodyReadStart: () => {
            resolveReadStart();
          },
        });
        const req = Object.assign(new EventEmitter(), {
          method: "POST",
          url: `/api/v1/tasks/${taskId}/prompt`,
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
            order.push("res.end");
          },
        }) as any;

        const pending = handler(req, res);
        await readStarted;
        req.emit("data", Buffer.from("{}"));
        req.emit("end");
        await pending;

        assert.equal(status, 400);
        assert.deepEqual(order.slice(0, 2), ["res.end", "release"]);
      } finally {
        tasks.releasePromptSubmission = origRelease;
      }
    });

    it("writes compact 202 response before an immediately rejected promptForText persists its error [ordering proof]", async () => {
      const taskId = await createTask();
      const order: string[] = [];
      let resolveErrorSaved!: () => void;
      const errorSaved = new Promise<void>((resolve) => {
        resolveErrorSaved = resolve;
      });
      const origSaveEvent = store.saveEvent.bind(store);
      store.saveEvent = (...args) => {
        if (args[1] === "error") {
          order.push("saveEvent:error");
          resolveErrorSaved();
        }
        return origSaveEvent(...args);
      };
      const origPromptForText = (mockBridge as any).promptForText;
      (mockBridge as any).promptForText = () =>
        Promise.reject(new Error("immediate compact boom"));
      try {
        let resolveReadStart!: () => void;
        const readStarted = new Promise<void>((resolve) => {
          resolveReadStart = resolve;
        });
        const handler = createRequestHandler({
          attachmentSecret: Buffer.alloc(32, 7),
          store,
          tasks,
          publicDir,
          dataDir: tmpDir,
          limits: { bash_output: 1024, image_upload: 1024 },
          sseManager: { broadcast() {} } as any,
          onRequestBodyReadStart: () => {
            resolveReadStart();
          },
        });
        const req = Object.assign(new EventEmitter(), {
          method: "POST",
          url: `/api/v1/tasks/${taskId}/compact`,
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
            order.push("res.end");
          },
        }) as any;

        const pending = handler(req, res);
        await readStarted;
        req.emit("data", Buffer.from("{}"));
        req.emit("end");
        await pending;
        await errorSaved;

        assert.equal(status, 202);
        assert.deepEqual(order, ["res.end", "saveEvent:error"]);
      } finally {
        store.saveEvent = origSaveEvent;
        (mockBridge as any).promptForText = origPromptForText;
      }
    });

    it("returns 400 with no side effects for null JSON and invalid attachments across write routes (with and without X-Client-Op-Id)", async () => {
      const taskId = await createTask();
      const initialEvents = store.getEvents(taskId).length;
      const initialTitle = store.getTask(taskId)?.title;

      // Prompt: attachments: false / 0 / "" / null, and JSON null / array
      for (const payload of [
        JSON.stringify({ text: "hi", attachments: false }),
        JSON.stringify({ text: "hi", attachments: 0 }),
        JSON.stringify({ text: "hi", attachments: "" }),
        JSON.stringify({ text: "hi", attachments: null }),
        "null",
        "[]",
      ]) {
        const resNoOp = await makeRequest(
          port,
          "POST",
          `/api/v1/tasks/${taskId}/prompt`,
          payload,
        );
        assert.equal(resNoOp.status, 400, `no-op prompt payload=${payload}`);

        const resWithOp = await makeRequest(
          port,
          "POST",
          `/api/v1/tasks/${taskId}/prompt`,
          payload,
          { "X-Client-Op-Id": `op-bad-${Math.random().toString(36).slice(2)}` },
        );
        assert.equal(
          resWithOp.status,
          400,
          `with-op prompt payload=${payload}`,
        );
      }

      // Other write routes with JSON "null" (previously threw TypeError → 500)
      for (const [method, path] of [
        ["PUT", `/api/v1/tasks/${taskId}/title`],
        ["POST", `/api/v1/tasks/${taskId}/bash`],
        ["PUT", `/api/v1/tasks/${taskId}/config/model`],
        ["POST", `/api/v1/tasks/${taskId}/clear`],
        ["POST", `/api/v1/tasks/${taskId}/compact`],
      ] as const) {
        const res = await makeRequest(port, method, path, "null");
        assert.equal(res.status, 400, `${method} ${path} with "null"`);
      }
      const instanceReload = await makeRequest(
        port,
        "POST",
        "/api/v1/agents/reload",
        "null",
      );
      assert.equal(instanceReload.status, 200);

      // Permission response: 503 when unbound before body read; 400 when bound with JSON "null"
      tasks.pendingPermissions.set("req-unbound-test", {
        requestId: "req-unbound-test",
        taskId,
        title: "Allow?",
        options: [{ optionId: "allow", label: "Allow" }],
      });
      const permUnboundRes = await makeRequest(
        port,
        "POST",
        `/api/v1/tasks/${taskId}/permissions/req-unbound-test`,
        "null",
      );
      assert.equal(permUnboundRes.status, 503);
      tasks.pendingPermissions.delete("req-unbound-test");

      const lease = tasks.authority.leaseFor(taskId);
      assert.ok(lease, "expected live task lease");
      tasks.pendingPermissions.set("req-null-test", {
        requestId: "req-null-test",
        taskId,
        title: "Allow?",
        options: [{ optionId: "allow", label: "Allow" }],
        execution: { agentId: tasks.defaultAgentId, lease },
      });
      const permRes = await makeRequest(
        port,
        "POST",
        `/api/v1/tasks/${taskId}/permissions/req-null-test`,
        "null",
      );
      assert.equal(permRes.status, 400);
      assert.ok(
        tasks.pendingPermissions.has("req-null-test"),
        "invalid permission body must not consume pending permission",
      );
      tasks.pendingPermissions.delete("req-null-test");

      // Zero side effects
      assert.equal(mockBridge.lastPromptArgs, null);
      assert.equal(store.getEvents(taskId).length, initialEvents);
      assert.equal(store.getTask(taskId)?.title, initialTitle);

      // Business error precedence preserved: 404 before body validation
      const missingRes = await makeRequest(
        port,
        "POST",
        "/api/v1/tasks/nonexistent-task/prompt",
        "null",
      );
      assert.equal(missingRes.status, 404);

      // Business error precedence preserved: 409 busy before body validation
      tasks.activePrompts.add(taskId);
      const busyRes = await makeRequest(
        port,
        "POST",
        `/api/v1/tasks/${taskId}/prompt`,
        "null",
      );
      tasks.activePrompts.delete(taskId);
      assert.equal(busyRes.status, 409);
    });
  });

  describe("GET /api/v1/tasks/:id/events", () => {
    it("returns task events", async () => {
      const taskId = await createTask();
      store.saveEvent(
        taskId,
        "user_message",
        { text: "hello" },
        { from_ref: "user" },
      );
      store.saveEvent(
        taskId,
        "assistant_message",
        { text: "hi there" },
        { from_ref: "agent" },
      );

      const res = await makeRequest(
        port,
        "GET",
        `/api/v1/tasks/${taskId}/events`,
      );
      assert.equal(res.status, 200);
      const body = JSON.parse(res.body);
      assert.equal(body.events.length, 2);
      assert.equal(body.events[0].data.type, "user_message");
      assert.equal(body.events[1].data.type, "assistant_message");
    });

    it("supports thinking filter", async () => {
      const taskId = await createTask();
      store.saveEvent(
        taskId,
        "user_message",
        { text: "hello" },
        { from_ref: "user" },
      );
      store.saveEvent(
        taskId,
        "thinking",
        { text: "hmm..." },
        { from_ref: "agent" },
      );
      store.saveEvent(
        taskId,
        "assistant_message",
        { text: "hi" },
        { from_ref: "agent" },
      );

      const res = await makeRequest(
        port,
        "GET",
        `/api/v1/tasks/${taskId}/events?thinking=0`,
      );
      const body = JSON.parse(res.body);
      assert.equal(body.events.length, 2);
      assert.ok(!body.events.some((e: any) => e.data.type === "thinking"));
      // Filtered projection preserves real DB prev = seq - 1, never fabricates prev.
      assert.equal(body.events[1].pos, 3);
      assert.equal(body.events[1].prev, 2);
    });

    it("supports after pagination", async () => {
      const taskId = await createTask();
      store.saveEvent(
        taskId,
        "user_message",
        { text: "first" },
        { from_ref: "user" },
      );
      store.saveEvent(
        taskId,
        "user_message",
        { text: "second" },
        { from_ref: "user" },
      );

      const allEvents = store.getEvents(taskId);
      const firstSeq = allEvents[0].seq;

      const res = await makeRequest(
        port,
        "GET",
        `/api/v1/tasks/${taskId}/events?after=${firstSeq}`,
      );
      const body = JSON.parse(res.body);
      assert.equal(body.events.length, 1);
      assert.equal(JSON.parse(body.events[0].data.data).text, "second");
    });

    it("returns 404 for unknown task", async () => {
      const res = await makeRequest(
        port,
        "GET",
        "/api/v1/tasks/nonexistent/events",
      );
      assert.equal(res.status, 404);
    });
  });
});
