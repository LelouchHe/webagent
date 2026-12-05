import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { resetState, setupDOM, teardownDOM } from "./frontend-setup.ts";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("contract-15 unified coordinate input component", () => {
  let state: any;
  let dom: any;
  let commands: any;
  let slashCommands: any;
  let taskCommand: any;
  let directory: any;
  let calls: Array<{ url: string; init?: any }>;

  before(async () => {
    setupDOM();
    const stateMod = await import("../public/js/state.ts");
    state = stateMod.state;
    dom = stateMod.dom;
    await import("../public/js/render.ts");
    commands = await import("../public/js/commands.ts");
    slashCommands = await import("../public/js/slash-commands.ts");
    taskCommand = await import("../public/js/task-command.ts");
    directory = await import("../public/js/agent-directory.ts");
  });

  after(() => {
    teardownDOM();
  });

  beforeEach(() => {
    resetState(state, dom);
    commands.__resetCommandsForTest();
    directory.resetAgentDirectoryForTest();
    directory.installAgentDirectory(
      [{ id: "hub-pi" }, { id: "hub-copilot" }],
      "hub-pi",
    );
    state.clientId = "cl-1";
    state.taskId = "hub-task";
    state.taskAgentId = "hub-pi";
    state.taskCwd = "/hub/work";
    state.taskCwdDisplay = "/hub/work";
    calls = [];
  });

  async function settle(ms = 15): Promise<void> {
    await new Promise((r) => setTimeout(r, ms));
  }

  function menuRows(): Array<{ primary: string; secondary: string }> {
    return [...dom.slashMenu.querySelectorAll(".slash-item")].map(
      (el: any) => ({
        primary: el.querySelector(".slash-primary")?.textContent ?? "",
        secondary: el.querySelector(".slash-secondary")?.textContent ?? "",
      }),
    );
  }

  function clickRow(primary: string): void {
    const row = [...dom.slashMenu.querySelectorAll(".slash-item")].find(
      (el: any) => el.querySelector(".slash-primary")?.textContent === primary,
    );
    assert.ok(
      row,
      `row ${JSON.stringify(primary)} not found in ${JSON.stringify(menuRows())}`,
    );
    row.dispatchEvent(
      new (globalThis.window as any).MouseEvent("mousedown", { bubbles: true }),
    );
  }

  function pressTab(): void {
    commands.handleSlashMenuKey(
      new (globalThis.window as any).KeyboardEvent("keydown", {
        key: "Tab",
        bubbles: true,
        cancelable: true,
      }),
    );
  }

  function pressArrowDown(): void {
    commands.handleSlashMenuKey(
      new (globalThis.window as any).KeyboardEvent("keydown", {
        key: "ArrowDown",
        bubbles: true,
        cancelable: true,
      }),
    );
  }

  function messages(): string[] {
    return [...dom.messages.children].map((el: any) => el.textContent ?? "");
  }

  it("drops /new and /clear writes when navigation generation advances during precheck or clear response, and does not apply a clear result after hydration once navigation moved on [behavior proof][regression guard]", async () => {
    let releaseProbe!: () => void;
    const probeGate = new Promise<void>((r) => {
      releaseProbe = r;
    });
    let releaseClear!: () => void;
    let clearGate = new Promise<void>((r) => {
      releaseClear = r;
    });
    let snapshotStarted: () => void = () => {};
    let releaseSnap!: () => void;
    let snapGate: Promise<void> = Promise.resolve();

    globalThis.fetch = (async (input: any, init?: any) => {
      const url = typeof input === "string" ? input : String(input);
      calls.push({ url, init });
      if (url.startsWith("/api/v1/files/info?")) {
        await probeGate;
        return json({
          path: "/hub/work/sub",
          kind: "dir",
          name: "sub",
          size: 0,
          mtime: 1,
        });
      }
      if (/\/api\/v1\/tasks\/[^/]+\/clear$/.test(url)) {
        await clearGate;
        return json({
          id: "task-a",
          cwd: "/cleared-a",
          cwdDisplay: "/cleared-a",
          title: "Cleared A",
          configOptions: [],
        });
      }
      if (/\/api\/v1\/tasks\/[^/]+\/snapshot/.test(url)) {
        snapshotStarted();
        await snapGate;
        return json({
          seq: 1,
          task: {
            id: "task-a",
            cwd: "/cleared-a",
            cwdDisplay: "/cleared-a",
            title: "Cleared A",
            model: null,
            mode: null,
          },
          runtime: { busy: null, plan: null, contextUsage: null },
          agentCommands: { epoch: "", revision: 0, commands: [] },
        });
      }
      return json({});
    }) as typeof fetch;

    // 1. /clear delayed during precheck -> navigating to B sends no POST /clear
    state.taskId = "task-a";
    state.taskCwd = "/hub/work";
    const clearDuringProbe = slashCommands.submitClearField("./sub");
    await settle(5);
    state.taskSwitchGen++;
    state.taskId = "task-b";
    state.taskCwd = "/task-b";
    releaseProbe();
    await clearDuringProbe;
    assert.equal(
      calls.some((c) => c.url.endsWith("/clear")),
      false,
      "must not POST /clear after navigation during precheck",
    );
    assert.equal(state.taskCwd, "/task-b");

    // 2. Stale clear response: nav-gen bumps while POST /clear is in flight -> NO reset and NO snapshot request
    calls = [];
    state.taskId = "task-a";
    state.taskCwd = "/hub/work";
    state.pendingToolCallIds.add("tc-active");
    const clearDuringResp = slashCommands.submitClearField("");
    await settle(5);
    state.taskSwitchGen++;
    state.taskId = "task-b";
    state.taskCwd = "/task-b";
    state.taskTitle = "Task B";
    releaseClear();
    await clearDuringResp;
    assert.equal(
      state.pendingToolCallIds.has("tc-active"),
      true,
      "stale clear response must not run resetClearedExecution",
    );
    assert.equal(
      calls.some((c) => c.url.includes("/snapshot")),
      false,
      "stale clear response must not start hydrateTaskRuntime snapshot request",
    );
    assert.equal(state.taskCwd, "/task-b");
    assert.equal(state.taskTitle, "Task B");

    // 3. Hydration fence: switch tasks only AFTER a valid snapshot request has started
    calls = [];
    clearGate = Promise.resolve();
    const snapshotStartedPromise = new Promise<void>((r) => {
      snapshotStarted = r;
    });
    snapGate = new Promise<void>((r) => {
      releaseSnap = r;
    });
    state.taskId = "task-a";
    state.taskCwd = "/hub/work";
    const clearDuringHydrate = slashCommands.submitClearField("");
    await snapshotStartedPromise;
    assert.ok(
      calls.some((c) => c.url.includes("/api/v1/tasks/task-a/snapshot")),
      "snapshot request must have started before navigation",
    );
    state.taskSwitchGen++;
    state.taskId = "task-b";
    state.taskCwd = "/task-b";
    state.taskTitle = "Task B";
    releaseSnap();
    await clearDuringHydrate;
    assert.equal(
      state.taskCwd,
      "/task-b",
      "task B cwd must not be overwritten after hydration fence",
    );
    assert.equal(
      state.taskTitle,
      "Task B",
      "task B title must not be overwritten after hydration fence",
    );
  });

  it("+ survives ordinary navigation within the same connection but aborts when connectionEpoch changes [behavior proof][regression guard]", async () => {
    let releaseProbe!: () => void;
    let probeGate = new Promise<void>((r) => {
      releaseProbe = r;
    });
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = typeof input === "string" ? input : String(input);
      calls.push({ url, init });
      if (url.startsWith("/api/v1/files/info?")) {
        await probeGate;
        return json({
          path: "/hub/work/sub",
          kind: "dir",
          name: "sub",
          size: 0,
          mtime: 1,
        });
      }
      if (
        /^\/api\/v1\/tasks\/[^/]+\/create$/.test(url.split("?")[0]) &&
        init?.method === "POST"
      ) {
        return json({ id: "c1", cwd: "/hub/work/sub" }, 201);
      }
      return json({});
    }) as typeof fetch;

    // 1. Ordinary navigation during + probe does NOT cancel creation for captured parent A
    state.taskId = "task-a";
    state.taskCwd = "/hub/work";
    const p1 = taskCommand.executeTaskCommand("+child ./sub");
    await settle(5);
    state.taskSwitchGen++;
    state.taskId = "task-b";
    state.taskCwd = "/task-b";
    releaseProbe();
    await p1;
    const post1 = calls.find(
      (c) =>
        c.url === "/api/v1/tasks/task-a/create" && c.init?.method === "POST",
    );
    assert.ok(post1, "+ should still create for captured parent A");
    assert.equal(JSON.parse(post1.init.body).parentId, undefined);

    // 2. connectionEpoch change cancels + before POST
    calls = [];
    probeGate = new Promise<void>((r) => {
      releaseProbe = r;
    });
    state.taskId = "task-a";
    state.taskCwd = "/hub/work";
    const p2 = taskCommand.executeTaskCommand("+child2 ./sub");
    await settle(5);
    state.connectionEpoch++;
    releaseProbe();
    await p2;
    assert.equal(
      calls.some(
        (c) =>
          (c.url.split("?")[0] === "/api/v1/tasks" ||
            /^\/api\/v1\/tasks\/[^/]+\/create$/.test(c.url.split("?")[0])) &&
          c.init?.method === "POST",
      ),
      false,
      "connectionEpoch bump must cancel pending + POST",
    );
  });

  it("fill gestures (Tab, host completion click/Tab, folder click) never write [regression guard]", async () => {
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = typeof input === "string" ? input : String(input);
      calls.push({ url, init });
      const path = url.split("?")[0];
      const sp = new URL(url, "http://localhost").searchParams;
      if (path === "/api/v1/agents") {
        if (sp.get("host") === "peer") {
          return json({
            defaultAgentId: "peer-pi",
            agents: [{ id: "peer-pi", info: null }],
          });
        }
        return json({
          defaultAgentId: "hub-pi",
          agents: [
            { id: "hub-pi", info: null },
            { id: "hub-copilot", info: null },
          ],
        });
      }
      if (path === "/api/v1/hosts") {
        return json([
          {
            name: "peer",
            url: "http://peer",
            state: "connected",
            since: "2026-01-01T00:00:00Z",
          },
        ]);
      }
      if (path === "/api/v1/files/list") {
        return json({
          path: "/hub/work",
          pathDisplay: "/hub/work",
          parent: "/",
          truncated: false,
          entries: [{ name: "sub", kind: "dir", size: null, mtime: 1 }],
        });
      }
      if (path === "/api/v1/recent-paths") return json([]);
      return json({});
    }) as typeof fetch;

    // 1. Host completion click and Tab in /new
    dom.input.value = "/new peer-pi@";
    commands.updateSlashMenu();
    await settle();
    clickRow("peer");
    assert.equal(dom.input.value, "/new peer-pi@peer:");

    // 2. Host completion Tab in +
    dom.input.value = "+worker peer-pi@";
    commands.updateSlashMenu();
    await settle();
    pressArrowDown(); // move from action row to host row "peer"
    pressTab();
    assert.equal(dom.input.value, "+worker peer-pi@peer:");

    // 3. Folder click in /new, /clear, and +
    dom.input.value = "/new s";
    commands.updateSlashMenu();
    await settle();
    clickRow("sub");
    assert.equal(dom.input.value, "/new sub/");

    dom.input.value = "/clear s";
    commands.updateSlashMenu();
    await settle();
    clickRow("sub");
    assert.equal(dom.input.value, "/clear sub/");

    dom.input.value = "+worker s";
    commands.updateSlashMenu();
    await settle();
    clickRow("sub");
    assert.equal(dom.input.value, "+worker sub/");

    assert.equal(
      calls.some((c) => c.init?.method === "POST"),
      false,
      "no fill gesture may ever issue a POST",
    );
  });

  it("handles bare /clear without extra reads, resolves relative/absolute /clear with .. folding, and rejects ~user [behavior proof]", async () => {
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = typeof input === "string" ? input : String(input);
      calls.push({ url, init });
      if (url.startsWith("/api/v1/files/info?")) {
        const p = new URL(url, "http://localhost").searchParams.get("path");
        return json({ path: p, kind: "dir", name: "x", size: 0, mtime: 1 });
      }
      if (/\/api\/v1\/tasks\/[^/]+\/clear$/.test(url)) {
        const body = JSON.parse(init.body);
        return json({
          id: state.taskId,
          cwd: body.cwd ?? state.taskCwd,
          title: "T",
          configOptions: [],
        });
      }
      if (/\/api\/v1\/tasks\/[^/]+\/snapshot/.test(url)) {
        return json({
          version: 1,
          stateSeq: 1,
          task: { id: state.taskId, cwd: state.taskCwd, title: "T" },
          configOptions: [],
          busy: null,
        });
      }
      return json({});
    }) as typeof fetch;

    // 1. Bare /clear: no agents, hosts, or files/info fetch
    await slashCommands.submitClearField("");
    assert.equal(
      calls.some(
        (c) =>
          c.url.startsWith("/api/v1/agents") ||
          c.url.startsWith("/api/v1/hosts") ||
          c.url.startsWith("/api/v1/files/info"),
      ),
      false,
      "bare /clear must not fetch agents, hosts, or files/info",
    );

    // 2. Relative /clear with .. folding: prechecked path == submitted path
    calls = [];
    state.taskCwd = "/hub/work";
    await slashCommands.submitClearField("symlink/../real");
    const infoUrl = calls.find((c) =>
      c.url.startsWith("/api/v1/files/info?"),
    )?.url;
    const clearCall = calls.find((c) => c.url.endsWith("/clear"));
    assert.ok(infoUrl && clearCall);
    const probedPath = new URL(infoUrl, "http://localhost").searchParams.get(
      "path",
    );
    const sentCwd = JSON.parse(clearCall.init.body).cwd;
    assert.equal(probedPath, "/hub/work/real");
    assert.equal(sentCwd, "/hub/work/real");

    // 3. ~user rejected before precheck
    calls = [];
    await slashCommands.submitClearField("~alice/repo");
    assert.equal(
      calls.some((c) => c.url.endsWith("/clear")),
      false,
    );
    assert.ok(messages().some((m) => m.includes("Unsupported ~user")));
  });

  it("rejects cross-host bare relative paths, rejects @X: with no defaultAgentId, rejects /clear @host, and separates task_not_routed from file 404 [behavior proof]", async () => {
    const peerDefault: string | null = null;
    let infoMode: "ok" | "not_routed" | "enoent" = "ok";

    globalThis.fetch = (async (input: any, init?: any) => {
      const url = typeof input === "string" ? input : String(input);
      calls.push({ url, init });
      const path = url.split("?")[0];
      const sp = new URL(url, "http://localhost").searchParams;
      if (path === "/api/v1/hosts") {
        return json([
          {
            name: "peer",
            url: "http://peer",
            state: "connected",
            since: "2026-01-01T00:00:00Z",
          },
        ]);
      }
      if (path === "/api/v1/agents") {
        if (sp.get("host") === "peer") {
          return json({
            defaultAgentId: peerDefault,
            agents: [{ id: "peer-pi", info: null }],
          });
        }
        return json({
          defaultAgentId: "hub-pi",
          agents: [{ id: "hub-pi", info: null }],
        });
      }
      if (path === "/api/v1/files/info") {
        if (infoMode === "not_routed") {
          return json(
            { error: "Task not found", code: "task_not_routed" },
            404,
          );
        }
        if (infoMode === "enoent") {
          return json({ error: "Path does not exist" }, 404);
        }
        return json({
          path: sp.get("path"),
          kind: "dir",
          name: "x",
          size: 0,
          mtime: 1,
        });
      }
      return json({});
    }) as typeof fetch;

    // 1. Bare relative path after named host rejected before submit
    await slashCommands.submitCreateField("peer-pi@peer:repo");
    assert.ok(
      messages().some((m) => m.includes("/…") && m.includes("~/…")),
      `expected /… or ~/… hint, got: ${JSON.stringify(messages())}`,
    );
    assert.equal(
      calls.some((c) => c.init?.method === "POST"),
      false,
    );

    // 2. @peer: with no defaultAgentId rejected (never falls back to hub's hub-pi)
    dom.messages.innerHTML = "";
    await slashCommands.submitCreateField("@peer:");
    assert.ok(
      messages().some((m) => m.includes("has no default agent")),
      `expected no-default error, got: ${JSON.stringify(messages())}`,
    );
    assert.equal(
      calls.some((c) => c.init?.method === "POST"),
      false,
    );

    // 3. /clear pi@peer: rejected before submit with /new hint; /clear menu shows no host hint
    dom.messages.innerHTML = "";
    calls = [];
    await slashCommands.submitClearField("peer-pi@peer:");
    assert.ok(
      messages().some((m) => m.includes("/new agent@host:")),
      `expected /new hint, got: ${JSON.stringify(messages())}`,
    );
    assert.equal(
      calls.some((c) => c.init?.method === "POST"),
      false,
    );

    // 4. task_not_routed 404 vs file 404
    dom.messages.innerHTML = "";
    infoMode = "not_routed";
    await slashCommands.submitCreateField("/missing");
    assert.ok(
      messages().some((m) => m.includes("no longer reachable")),
      `expected task_not_routed message, got: ${JSON.stringify(messages())}`,
    );
    assert.equal(
      messages().some((m) => m.includes("directory not found")),
      false,
    );

    dom.messages.innerHTML = "";
    infoMode = "enoent";
    await slashCommands.submitCreateField("/missing");
    assert.ok(
      messages().some((m) => m.includes("directory not found")),
      `expected directory not found, got: ${JSON.stringify(messages())}`,
    );
  });

  it("reports unknown host coordinates without probing or creating a local path", async () => {
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = typeof input === "string" ? input : String(input);
      calls.push({ url, init });
      const { pathname, searchParams } = new URL(url, "http://localhost");
      if (pathname === "/api/v1/hosts") {
        return json([
          {
            name: "peer",
            url: "http://peer",
            state: "connected",
            since: "2026-01-01T00:00:00Z",
          },
        ]);
      }
      if (pathname === "/api/v1/agents") {
        return json({ defaultAgentId: "hub-pi", agents: [{ id: "hub-pi" }] });
      }
      // The local path exists, so falling back would be able to create a Task.
      if (pathname === "/api/v1/files/info") {
        return json({
          path: searchParams.get("path"),
          kind: "dir",
          name: "local",
          size: 0,
          mtime: 1,
        });
      }
      if (pathname === "/api/v1/files/list") {
        return json({
          path: searchParams.get("path"),
          entries: [{ name: "pkg", kind: "dir", size: null, mtime: 1 }],
        });
      }
      if (pathname === "/api/v1/tasks" && init?.method === "POST") {
        return json({ id: "local-child", cwd: "/hub/work/hub-pi@peeer:" }, 201);
      }
      return json([]);
    }) as typeof fetch;

    dom.input.value = "/new @PE";
    commands.updateSlashMenu();
    await settle();
    assert.ok(menuRows().some((row) => row.primary === "peer"));
    calls = [];

    const error = 'Host "peeer" is not configured';
    dom.input.value = "/new hub-pi@peeer:";
    commands.updateSlashMenu();
    await settle();
    assert.ok(menuRows().some((row) => row.primary === error));

    await slashCommands.submitCreateField("hub-pi@peeer:");
    assert.ok(messages().some((message) => message.includes(error)));
    dom.messages.innerHTML = "";
    await taskCommand.executeTaskCommand("+child @peeer:");
    assert.ok(messages().some((message) => message.includes(error)));
    dom.messages.innerHTML = "";
    await slashCommands.submitCreateField("@Peer:");
    assert.ok(
      messages().some((message) =>
        message.includes('Host "Peer" is not configured'),
      ),
    );
    assert.ok(
      calls.every(
        ({ url, init }) =>
          !url.includes("/files/") &&
          !url.includes("/recent-paths") &&
          !url.includes("host=peeer") &&
          !url.includes("host=Peer") &&
          init?.method !== "POST",
      ),
    );

    await taskCommand.executeTaskCommand("+child ./hub-pi@peeer:");
    const post = calls.find(({ init }) => init?.method === "POST");
    assert.ok(post);
    assert.equal(JSON.parse(post.init.body).cwd, "/hub/work/hub-pi@peeer:");

    dom.input.value = "/new @scope/pkg";
    commands.updateSlashMenu();
    await settle();
    assert.ok(menuRows().some((row) => row.primary === "pkg"));
  });

  it("switches target host live in open menu without leaking source cwd or hub recents, and flags missing agent on peer [behavior proof]", async () => {
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = typeof input === "string" ? input : String(input);
      calls.push({ url, init });
      const path = url.split("?")[0];
      const sp = new URL(url, "http://localhost").searchParams;
      if (path === "/api/v1/hosts") {
        return json([
          {
            name: "peer",
            url: "http://peer",
            state: "connected",
            since: "2026-01-01T00:00:00Z",
          },
        ]);
      }
      if (path === "/api/v1/agents") {
        if (sp.get("host") === "peer") {
          return json({
            defaultAgentId: "peer-pi",
            agents: [{ id: "peer-pi", info: null }],
          });
        }
        return json({
          defaultAgentId: "hub-pi",
          agents: [
            { id: "hub-pi", info: null },
            { id: "hub-copilot", info: null },
          ],
        });
      }
      if (path === "/api/v1/recent-paths") {
        if (sp.get("host") === "peer") {
          return json([
            {
              cwd: "/peer/only",
              cwdDisplay: "/peer/only",
              lastUsedAt: "2026-01-01T00:00:00Z",
            },
          ]);
        }
        if (sp.get("at") === "r1-task") {
          return json([
            {
              cwd: "/r1/only",
              cwdDisplay: "/r1/only",
              lastUsedAt: "2026-01-01T00:00:00Z",
            },
          ]);
        }
        return json([
          {
            cwd: "/hub/only",
            cwdDisplay: "/hub/only",
            lastUsedAt: "2026-01-01T00:00:00Z",
          },
        ]);
      }
      return json({});
    }) as typeof fetch;

    // 1. Open /new on hub task -> sees /hub/only, then type @peer: -> sees /peer/only and NEVER /hub/work or /hub/only
    dom.input.value = "/new ";
    commands.updateSlashMenu();
    await settle();
    assert.ok(menuRows().some((r) => r.primary === "/hub/only"));

    dom.input.value = "/new hub-copilot@";
    commands.updateSlashMenu();
    await settle();
    assert.ok(
      menuRows().some(
        (r) =>
          r.primary === "peer" &&
          r.secondary.includes("no hub-copilot") &&
          r.secondary.includes("peer-pi"),
      ),
      `expected missing-agent annotation on peer, got: ${JSON.stringify(menuRows())}`,
    );

    dom.input.value = "/new peer-pi@peer:";
    commands.updateSlashMenu();
    await settle();
    const peerPrimaries = menuRows().map((r) => r.primary);
    assert.ok(peerPrimaries.includes("peer-pi@peer:/peer/only"));
    assert.equal(
      peerPrimaries.some(
        (p) => p.includes("/hub/work") || p.includes("/hub/only"),
      ),
      false,
      "source hub cwd/recents must not leak into target peer recents",
    );

    // 2. Switch to remote task r1-task -> does not flash hub's /hub/only
    commands.hideSlashMenu();
    state.taskId = "r1-task";
    state.taskCwd = "/r1/work";
    state.taskCwdDisplay = "/r1/work";
    dom.input.value = "/new ";
    commands.updateSlashMenu();
    // Synchronous check BEFORE fetch resolves: hub's /hub/only must NOT flash!
    assert.equal(
      menuRows().some((r) => r.primary.includes("/hub/only")),
      false,
      "hub recent paths must never flash on remote task",
    );
    await settle();
    assert.ok(menuRows().some((r) => r.primary === "/r1/only"));
  });

  it("rejects /clear @peer before probing even when <cwd>/@peer exists, while keeping ./@peer local [behavior proof][regression guard]", async () => {
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = typeof input === "string" ? input : String(input);
      calls.push({ url, init });
      if (url.startsWith("/api/v1/files/info?")) {
        const p = new URL(url, "http://localhost").searchParams.get("path");
        return json({ path: p, kind: "dir", name: "@peer", size: 0, mtime: 1 });
      }
      if (/\/api\/v1\/tasks\/[^/]+\/clear$/.test(url)) {
        const body = JSON.parse(init.body);
        return json({
          id: state.taskId,
          cwd: body.cwd,
          title: "T",
          configOptions: [],
        });
      }
      if (/\/api\/v1\/tasks\/[^/]+\/snapshot/.test(url)) {
        return json({
          seq: 1,
          task: {
            id: state.taskId,
            cwd: "/hub/work/@peer",
            title: "T",
            model: null,
            mode: null,
          },
          runtime: { busy: null, plan: null, contextUsage: null },
          agentCommands: { epoch: "", revision: 0, commands: [] },
        });
      }
      return json({});
    }) as typeof fetch;

    // 1. `/clear @peer` is rejected before any files/info or POST /clear
    await slashCommands.submitClearField("@peer");
    assert.ok(
      messages().some((m) => m.includes("/new agent@host:")),
      `expected /new hint, got: ${JSON.stringify(messages())}`,
    );
    assert.equal(
      calls.some((c) => c.url.startsWith("/api/v1/files/info")),
      false,
      "/clear @peer must not probe files/info",
    );
    assert.equal(
      calls.some((c) => c.init?.method === "POST"),
      false,
      "/clear @peer must not send POST",
    );

    // 2. `/clear ./@peer` stays an explicit local path and rotates into /hub/work/@peer
    calls = [];
    await slashCommands.submitClearField("./@peer");
    const clearCall = calls.find((c) => c.url.endsWith("/clear"));
    assert.ok(clearCall, "/clear ./@peer must POST /clear");
    assert.equal(JSON.parse(clearCall.init.body).cwd, "/hub/work/@peer");

    // 3. `/clear @scope/pkg` is not host syntax (`/` cannot appear in a host
    // id) and stays a relative path under the task cwd.
    calls = [];
    await slashCommands.submitClearField("@scope/pkg");
    const scopedCall = calls.find((c) => c.url.endsWith("/clear"));
    assert.ok(scopedCall, "/clear @scope/pkg must POST /clear");
    assert.equal(
      JSON.parse(scopedCall.init.body).cwd,
      "/hub/work/@peer/@scope/pkg",
    );
  });

  it("waits for cold metadata before listing files, shows no stale owner rows after a target switch, shows missing-agent warning while loading, narrows xxx: disambiguation, and preserves recentPathsLimit=0 [behavior proof][regression guard]", async () => {
    let releaseHosts!: () => void;
    let hostsGate = new Promise<void>((r) => {
      releaseHosts = r;
    });
    let releasePeerRecents!: () => void;
    const peerRecentsGate = new Promise<void>((r) => {
      releasePeerRecents = r;
    });
    let releaseOwnerRecents!: () => void;
    const ownerRecentsGate = new Promise<void>((r) => {
      releaseOwnerRecents = r;
    });

    globalThis.fetch = (async (input: any, init?: any) => {
      const url = typeof input === "string" ? input : String(input);
      calls.push({ url, init });
      const path = url.split("?")[0];
      const sp = new URL(url, "http://localhost").searchParams;
      if (path === "/api/v1/hosts") {
        await hostsGate;
        return json([
          {
            name: "peer",
            url: "http://peer",
            state: "connected",
            since: "2026-01-01T00:00:00Z",
          },
        ]);
      }
      if (path === "/api/v1/agents") {
        if (sp.get("host") === "peer") {
          return json({
            defaultAgentId: "peer-pi",
            agents: [{ id: "peer-pi", info: null }],
          });
        }
        return json({
          defaultAgentId: "hub-pi",
          agents: [
            { id: "hub-pi", info: null },
            { id: "hub-copilot", info: null },
          ],
        });
      }
      if (path === "/api/v1/files/list") {
        return json({
          path: "/repo",
          pathDisplay: "/repo",
          parent: "/",
          truncated: false,
          entries: [{ name: "peer-dir", kind: "dir", size: null, mtime: 1 }],
        });
      }
      if (path === "/api/v1/files/info") {
        return json({
          path: sp.get("path"),
          kind: "dir",
          name: "x",
          size: 0,
          mtime: 1,
        });
      }
      if (path === "/api/v1/recent-paths") {
        if (sp.get("host") === "peer") {
          await peerRecentsGate;
          return json([
            {
              cwd: "/peer/only",
              cwdDisplay: "/peer/only",
              lastUsedAt: "2026-01-01T00:00:00Z",
            },
          ]);
        }
        await ownerRecentsGate;
        return json([
          {
            cwd: "/owner/late",
            cwdDisplay: "/owner/late",
            lastUsedAt: "2026-01-01T00:00:00Z",
          },
        ]);
      }
      return json({});
    }) as typeof fetch;

    // 1. Cold pasted `/new @peer:/repo/` must NOT list files on the owner before hosts resolves
    dom.input.value = "/new @peer:/repo/";
    commands.updateSlashMenu();
    await settle(10);
    assert.equal(
      calls.some((c) => c.url.startsWith("/api/v1/files/list")),
      false,
      "must not call files/list while hosts metadata is still loading",
    );
    releaseHosts();
    await settle();
    const listCalls = calls.filter((c) =>
      c.url.startsWith("/api/v1/files/list"),
    );
    assert.equal(listCalls.length, 1);
    assert.equal(
      new URL(listCalls[0].url, "http://localhost").searchParams.get("host"),
      "peer",
      "files/list must target peer only after hosts resolves",
    );

    // 2. Settled missing-agent warning renders independently while peer recents are still loading
    hostsGate = Promise.resolve();
    dom.input.value = "/new hub-copilot@peer:";
    commands.updateSlashMenu();
    await settle();
    const loadingRows = menuRows().map((r) => r.primary);
    assert.ok(
      loadingRows.includes("(loading...)"),
      `expected (loading...), got: ${JSON.stringify(loadingRows)}`,
    );
    assert.ok(
      loadingRows.some((p) =>
        p.includes('host "peer" has no agent "hub-copilot"'),
      ),
      `expected missing-agent warning while loading, got: ${JSON.stringify(loadingRows)}`,
    );
    releasePeerRecents();

    // 3. Old path watcher is released when switching from owner recents to `@peer:`
    commands.hideSlashMenu();
    calls = [];
    state.recentPathsLimit = 0;
    dom.input.value = "/new ";
    commands.updateSlashMenu();
    await settle(10);
    // recentPathsLimit=0 must NOT be rewritten to limit=10
    const recentCall = calls.find((c) =>
      c.url.startsWith("/api/v1/recent-paths"),
    );
    assert.ok(recentCall);
    assert.equal(
      new URL(recentCall.url, "http://localhost").searchParams.get("limit"),
      null,
      "recentPathsLimit=0 must pass through without limit=10",
    );
    // Now switch target to @peer: while owner recents is still held, then release owner recents
    dom.input.value = "/new @peer:";
    commands.updateSlashMenu();
    await settle();
    releaseOwnerRecents();
    await settle();
    assert.equal(
      menuRows().some((r) => r.primary.includes("/owner/late")),
      false,
      "released old owner recents must not repaint after target switched to @peer:",
    );

    // 4. Plain paths with colons (`/work/release:old`, `C:/repo`) do NOT block on /api/v1/agents at submit
    calls = [];
    await slashCommands.submitCreateField("/work/release:old");
    await slashCommands.submitCreateField("C:/repo");
    assert.equal(
      calls.some((c) => c.url.startsWith("/api/v1/agents")),
      false,
      "plain paths with colons must not fetch /api/v1/agents",
    );
  });
});
