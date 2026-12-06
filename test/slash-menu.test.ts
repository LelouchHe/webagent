import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { setupDOM, teardownDOM, resetState } from "./frontend-setup.ts";

describe("slash menu — Tab vs Click behavior", () => {
  let state: any;
  let dom: any;
  let commands: any;
  let slashCommands: any;
  let fetchCalls: Array<{ url: string; init?: any }>;

  before(async () => {
    setupDOM();
    (globalThis as any).Notification = {
      permission: "default",
      requestPermission: async () => "default",
    };
    const stateMod = await import("../public/js/state.ts");
    state = stateMod.state;
    dom = stateMod.dom;
    await import("../public/js/render.ts");
    slashCommands = await import("../public/js/slash-commands.ts");
    commands = await import("../public/js/commands.ts");
  });

  after(() => {
    teardownDOM();
  });

  beforeEach(() => {
    resetState(state, dom);
    commands.__resetCommandsForTest();
    (globalThis as any).Notification = {
      permission: "default",
      requestPermission: async () => "default",
    };
    fetchCalls = [];
    globalThis.fetch = ((url: string, init?: any) => {
      fetchCalls.push({ url, init });
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ publicKey: "test-key" }),
      });
    }) as any;
    state.clientId = "cl-1";
    state.taskId = "s1";
  });

  function makeTabEvent(): any {
    return { key: "Tab", preventDefault() {} };
  }

  function messageLines(): string[] {
    return [...dom.messages.children].map((el: any) => el.textContent);
  }

  // -----------------------------------------------------------------------
  // Tab: always fills input, never executes
  // -----------------------------------------------------------------------

  it("lists top-level commands alphabetically", () => {
    const names = slashCommands.ROOT.children.map((n: any) => n.name);
    assert.deepEqual(names, [...names].sort());
  });

  it("Tab on top-level command fills input without executing", () => {
    dom.input.value = "/";
    commands.updateSlashMenu();
    assert.ok(
      dom.slashMenu.classList.contains("active"),
      "menu should be active",
    );

    const handled = commands.handleSlashMenuKey(makeTabEvent());
    assert.equal(handled, true, "Tab should be handled");
    // Input should have a command filled in (e.g. "/cancel" or "/help")
    assert.ok(
      dom.input.value.startsWith("/"),
      `input should have command, got: ${dom.input.value}`,
    );
    // No system messages should appear (no execution)
    assert.equal(
      messageLines().length,
      0,
      "Tab should not execute the command",
    );
  });

  it("Tab on notify submenu fills input with /notify <option> without executing", async () => {
    dom.input.value = "/notify ";
    commands.updateSlashMenu();
    await new Promise((r) => setTimeout(r, 10));
    assert.ok(
      dom.slashMenu.classList.contains("active"),
      "notify submenu should be active",
    );

    const handled = commands.handleSlashMenuKey(makeTabEvent());
    assert.equal(handled, true, "Tab should be handled");
    // Input should be filled with the full command
    assert.ok(
      dom.input.value.startsWith("/notify ") &&
        dom.input.value.length > "/notify ".length,
      `input should have /notify on or /notify off, got: "${dom.input.value}"`,
    );
    // No execution — no system messages
    assert.equal(messageLines().length, 0, "Tab should not execute /notify");
  });

  it("uses the agent's thought_level option for the /think menu", async () => {
    state.configOptions = [
      {
        type: "select",
        id: "thought_level",
        category: "thought_level",
        name: "Thinking",
        currentValue: "medium",
        options: [
          { value: "medium", name: "Medium" },
          { value: "high", name: "High" },
        ],
      },
    ];
    dom.input.value = "/think ";

    commands.updateSlashMenu();
    await new Promise((r) => setTimeout(r, 0));

    assert.ok(dom.slashMenu.classList.contains("active"));
    assert.match(dom.slashMenu.textContent, /Medium/);
    assert.match(dom.slashMenu.textContent, /High/);
  });

  it("shows plan visibility options with descriptions and current marker", async () => {
    const events = await import("../public/js/events.ts");
    events.handleEvent({
      type: "plan",
      taskId: "s1",
      entries: [{ content: "Current work", status: "in_progress" }],
    });
    events.handleEvent({
      type: "state_patch",
      taskId: "s1",
      seq: 1,
      patch: {
        runtime: {
          plan: [{ content: "Current work", status: "in_progress" }],
        },
      },
    });
    dom.input.value = "/plan ";

    commands.updateSlashMenu();
    await new Promise((r) => setTimeout(r, 0));

    const rows = [...dom.slashMenu.querySelectorAll(".slash-item")];
    assert.deepEqual(
      rows.map((row: any) => ({
        prefix: row.querySelector(".slash-prefix")?.textContent,
        primary: row.querySelector(".slash-primary")?.textContent,
        secondary: row.querySelector(".slash-secondary")?.textContent,
      })),
      [
        {
          prefix: "*",
          primary: "show",
          secondary: "Show plan panel",
        },
        {
          prefix: "",
          primary: "hide",
          secondary: "Hide plan panel",
        },
        {
          prefix: "",
          primary: "toggle",
          secondary: "Toggle plan panel",
        },
      ],
    );
  });

  it("does not mark plan visibility current when no plan exists", async () => {
    const events = await import("../public/js/events.ts");
    events.handleEvent({
      type: "state_patch",
      taskId: "s1",
      seq: state.lastStateSeq + 1,
      patch: { runtime: { plan: null } },
    });
    dom.input.value = "/plan ";

    commands.updateSlashMenu();
    await new Promise((r) => setTimeout(r, 0));

    assert.deepEqual(
      [...dom.slashMenu.querySelectorAll(".slash-prefix")].map(
        (node) => node.textContent,
      ),
      ["", "", ""],
    );
  });

  it("Tab on config submenu fills input with /model <option> without executing", () => {
    state.configOptions = [
      {
        id: "model",
        name: "Model",
        options: [
          { value: "opus", name: "opus" },
          { value: "sonnet", name: "sonnet" },
        ],
      },
    ];
    dom.input.value = "/model ";
    commands.updateSlashMenu();
    assert.ok(
      dom.slashMenu.classList.contains("active"),
      "model submenu should be active",
    );

    const handled = commands.handleSlashMenuKey(makeTabEvent());
    assert.equal(handled, true, "Tab should be handled");
    assert.ok(
      dom.input.value.startsWith("/model "),
      `input should have /model <name>, got: "${dom.input.value}"`,
    );
    // No REST PUT sent (no execution)
    const putCall = fetchCalls.find((c) => c.init?.method === "PUT");
    assert.equal(putCall, undefined, "Tab should not send config change");
  });

  it("query fetches rerun only when fetchKey changes", async () => {
    const calls: string[] = [];
    const node = {
      name: "/dynamic-test",
      fetch: (query: string) => {
        calls.push(query);
        return [{ name: "item" }];
      },
      fetchKey: (query: string) => query.split("/")[0],
      toSpec: (item: unknown) => ({
        primary: (item as { name: string }).name,
      }),
    };
    slashCommands.ROOT.children.push(node);
    try {
      dom.input.value = "/dynamic-test alpha/a";
      commands.updateSlashMenu();
      await new Promise((r) => setTimeout(r, 0));
      assert.deepEqual(calls, ["alpha/a"]);

      // Same fetch key (`alpha`) — only local filtering should run.
      dom.input.value = "/dynamic-test alpha/b";
      commands.updateSlashMenu();
      await new Promise((r) => setTimeout(r, 0));
      assert.deepEqual(calls, ["alpha/a"]);

      // New key (`beta`) — fetch the new scope once.
      dom.input.value = "/dynamic-test beta/b";
      commands.updateSlashMenu();
      await new Promise((r) => setTimeout(r, 0));
      assert.deepEqual(calls, ["alpha/a", "beta/b"]);
    } finally {
      slashCommands.ROOT.children.pop();
    }
  });

  it("drops a stale query-fetch response after fetchKey changes", async () => {
    let resolveAlpha!: (items: unknown[]) => void;
    let resolveBeta!: (items: unknown[]) => void;
    const node = {
      name: "/dynamic-race",
      fetch: (query: string) =>
        new Promise<unknown[]>((resolve) => {
          if (query.startsWith("alpha")) resolveAlpha = resolve;
          else resolveBeta = resolve;
        }),
      fetchKey: (query: string) => query.split("/")[0],
      matches: () => true,
      toSpec: (item: unknown) => ({
        primary: (item as { name: string }).name,
      }),
    };
    slashCommands.ROOT.children.push(node);
    try {
      dom.input.value = "/dynamic-race alpha/a";
      commands.updateSlashMenu();
      dom.input.value = "/dynamic-race beta/b";
      commands.updateSlashMenu();

      resolveBeta([{ name: "beta-item" }]);
      await new Promise((r) => setTimeout(r, 0));
      assert.match(dom.slashMenu.textContent, /beta-item/);

      resolveAlpha([{ name: "alpha-item" }]);
      await new Promise((r) => setTimeout(r, 0));
      assert.match(dom.slashMenu.textContent, /beta-item/);
      assert.doesNotMatch(dom.slashMenu.textContent, /alpha-item/);
    } finally {
      slashCommands.ROOT.children.pop();
    }
  });

  it("drops an old response after a fetchKey A→B→A cycle", async () => {
    const alphaResolvers: Array<(items: unknown[]) => void> = [];
    let resolveBeta!: (items: unknown[]) => void;
    const node = {
      name: "/dynamic-aba",
      fetch: (query: string) =>
        new Promise<unknown[]>((resolve) => {
          if (query.startsWith("alpha")) alphaResolvers.push(resolve);
          else resolveBeta = resolve;
        }),
      fetchKey: (query: string) => query.split("/")[0],
      matches: () => true,
      toSpec: (item: unknown) => ({
        primary: (item as { name: string }).name,
      }),
    };
    slashCommands.ROOT.children.push(node);
    try {
      dom.input.value = "/dynamic-aba alpha/first";
      commands.updateSlashMenu();
      dom.input.value = "/dynamic-aba beta/middle";
      commands.updateSlashMenu();
      dom.input.value = "/dynamic-aba alpha/latest";
      commands.updateSlashMenu();

      alphaResolvers[1]([{ name: "new-alpha" }]);
      await new Promise((r) => setTimeout(r, 0));
      assert.match(dom.slashMenu.textContent, /new-alpha/);

      alphaResolvers[0]([{ name: "old-alpha" }]);
      await new Promise((r) => setTimeout(r, 0));
      assert.match(dom.slashMenu.textContent, /new-alpha/);
      assert.doesNotMatch(dom.slashMenu.textContent, /old-alpha/);
      resolveBeta([]);
    } finally {
      slashCommands.ROOT.children.pop();
    }
  });

  it("Tab uses a data row fill value without changing its display label", () => {
    const node = {
      name: "/fill-test",
      fetch: () => [{ label: "short.md", path: "/full/path/short.md" }],
      toSpec: (item: unknown) => {
        const row = item as { label: string; path: string };
        return { primary: row.label, fill: row.path };
      },
    };
    slashCommands.ROOT.children.push(node);
    try {
      dom.input.value = "/fill-test ";
      commands.updateSlashMenu();
      assert.ok(dom.slashMenu.textContent.includes("short.md"));

      commands.handleSlashMenuKey(makeTabEvent());
      assert.equal(dom.input.value, "/fill-test /full/path/short.md");
    } finally {
      slashCommands.ROOT.children.pop();
    }
  });

  it("Tab on config submenu uses option name not value", () => {
    state.configOptions = [
      {
        id: "mode",
        name: "Mode",
        options: [
          { value: "https://some-uri/agent", name: "Agent" },
          { value: "https://some-uri/plan", name: "Plan" },
        ],
      },
    ];
    dom.input.value = "/mode ";
    commands.updateSlashMenu();

    commands.handleSlashMenuKey(makeTabEvent());
    assert.equal(
      dom.input.value,
      "/mode Agent",
      "should use name, not URI value",
    );
  });

  it("/clear menu lists recent paths", async () => {
    state.taskCwd = "/current";
    globalThis.fetch = ((url: string, init?: any) => {
      fetchCalls.push({ url, init });
      const data = [
        { cwd: "/current", lastUsedAt: "2026-04-29T09:00:00.000Z" },
        { cwd: "/tmp/other", lastUsedAt: "2026-04-29T08:00:00.000Z" },
      ];
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve(data),
      });
    }) as any;

    dom.input.value = "/clear ";
    commands.updateSlashMenu();
    await new Promise((r) => setTimeout(r, 10));

    assert.ok(
      fetchCalls.some((c) => c.url.startsWith("/api/v1/recent-paths?limit=10")),
      "should fetch recent paths",
    );
    assert.ok(dom.slashMenu.textContent.includes("/current"));
    assert.ok(dom.slashMenu.textContent.includes("/tmp/other"));
  });

  it("/clear freeform row uses clear wording when typing a path", () => {
    dom.input.value = "/clear /tmp/new-place";
    commands.updateSlashMenu();

    assert.ok(
      dom.slashMenu.textContent.includes("clear and start at '/tmp/new-place'"),
      `expected clear freeform row, got: ${dom.slashMenu.textContent}`,
    );
  });

  it("/new menu lists recent paths and creates the child under the current task", async () => {
    state.taskId = "s1";
    state.taskCwd = "/current";
    globalThis.fetch = ((url: string, init?: any) => {
      fetchCalls.push({ url, init });
      if (url.startsWith("/api/v1/files/info?")) {
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              path: "/tmp/other",
              kind: "dir",
              name: "other",
              size: 0,
              mtime: 1,
            }),
        });
      }
      if (url.startsWith("/api/v1/recent-paths")) {
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve([
              { cwd: "/current", lastUsedAt: "2026-04-29T09:00:00.000Z" },
              { cwd: "/tmp/other", lastUsedAt: "2026-04-29T08:00:00.000Z" },
            ]),
        });
      }
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ id: "child-1", cwd: "/tmp/other" }),
      });
    }) as any;

    dom.input.value = "/new ";
    commands.updateSlashMenu();
    await new Promise((r) => setTimeout(r, 10));
    assert.ok(dom.slashMenu.textContent.includes("/tmp/other"));

    const rows = [...dom.slashMenu.querySelectorAll(".slash-item")];
    const target = rows.find(
      (row: any) =>
        row.querySelector(".slash-primary")?.textContent === "/tmp/other",
    );
    assert.ok(target, "expected the /tmp/other recent-path row");
    target.dispatchEvent(
      new (globalThis.window as any).MouseEvent("mousedown", { bubbles: true }),
    );
    await new Promise((r) => setTimeout(r, 20));

    const createCall = fetchCalls.find(
      (c) =>
        c.url.split("?")[0] === "/api/v1/tasks/s1/create" &&
        c.init?.method === "POST",
    );
    assert.ok(createCall, "expected POST /api/v1/tasks/s1/create");
    const body = JSON.parse(createCall.init.body);
    assert.equal(body.cwd, "/tmp/other");
    assert.equal(
      body.parentId,
      undefined,
      "/new menu addresses parent via URL, not body",
    );
    assert.equal(body.title, undefined, "/new stays unnamed (id title)");
  });

  it("/new picker leads with the action row and marks the current cwd first", async () => {
    state.taskId = "s1";
    state.taskCwd = "/current";
    state.taskCwdDisplay = "~/current";
    globalThis.fetch = ((url: string, init?: any) => {
      fetchCalls.push({ url, init });
      if (url.startsWith("/api/v1/recent-paths")) {
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve([
              { cwd: "/current", lastUsedAt: "2026-04-29T09:00:00.000Z" },
              { cwd: "/tmp/other", lastUsedAt: "2026-04-29T08:00:00.000Z" },
            ]),
        });
      }
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ id: "child-1", cwd: "/current" }),
      });
    }) as any;

    dom.input.value = "/new ";
    commands.updateSlashMenu();
    await new Promise((r) => setTimeout(r, 10));

    const rows = [...dom.slashMenu.querySelectorAll(".slash-item")].map(
      (row: any) => ({
        primary: row.querySelector(".slash-primary")?.textContent,
        prefix: row.querySelector(".slash-prefix")?.textContent,
      }),
    );
    // The action row is first; the recomputed current cwd takes the `*` slot
    // ahead of the recents and is not duplicated.
    assert.deepEqual(rows, [
      { primary: "create task", prefix: "↵" },
      { primary: "~/current", prefix: "*" },
      { primary: "/tmp/other", prefix: "" },
    ]);
  });

  it("/new action row creates in the current cwd when no path is typed", async () => {
    state.taskId = "s1";
    state.taskCwd = "/current";
    state.taskCwdDisplay = "~/current";
    globalThis.fetch = ((url: string, init?: any) => {
      fetchCalls.push({ url, init });
      if (url.startsWith("/api/v1/recent-paths")) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
      }
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ id: "child-1", cwd: "/current" }),
      });
    }) as any;

    dom.input.value = "/new ";
    commands.updateSlashMenu();
    await new Promise((r) => setTimeout(r, 10));

    const first = dom.slashMenu.querySelector(".slash-item");
    assert.ok(first, "expected the action row");
    assert.equal(
      first.querySelector(".slash-primary")?.textContent,
      "create task",
    );
    first.dispatchEvent(
      new (globalThis.window as any).MouseEvent("mousedown", { bubbles: true }),
    );
    await new Promise((r) => setTimeout(r, 20));

    const createCall = fetchCalls.find(
      (c) =>
        c.url.split("?")[0] === "/api/v1/tasks/s1/create" &&
        c.init?.method === "POST",
    );
    assert.ok(createCall, "the action row must create on click");
    const body = JSON.parse(createCall.init.body);
    assert.equal(body.cwd, "/current");
    assert.equal(body.parentId, undefined);
    assert.equal(body.title, undefined, "/new stays unnamed (id title)");
  });

  it("/new previews a typed path with an unambiguous at clause", async () => {
    state.taskCwd = "/current";
    state.taskCwdDisplay = "~/current";
    globalThis.fetch = ((url: string, init?: any) => {
      fetchCalls.push({ url, init });
      if (url.startsWith("/api/v1/recent-paths")) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    }) as any;

    dom.input.value = "/new /tmp/x";
    commands.updateSlashMenu();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(
      dom.slashMenu.querySelector(".slash-primary")?.textContent,
      "create task at '/tmp/x'",
    );

    // A path containing a quote switches to the shared JSON rendering so it
    // cannot read as another field.
    dom.input.value = "/new /tmp/x'y";
    commands.updateSlashMenu();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(
      dom.slashMenu.querySelector(".slash-primary")?.textContent,
      `create task at "/tmp/x'y"`,
    );
  });

  it("/new action row resolves a relative path against the current task cwd", async () => {
    state.taskId = "s1";
    state.taskCwd = "/current";
    state.taskCwdDisplay = "~/current";
    globalThis.fetch = ((url: string, init?: any) => {
      fetchCalls.push({ url, init });
      if (url.split("?")[0] === "/api/v1/tasks" && !init?.method) {
        return Promise.resolve({
          ok: true,
          text: () => Promise.resolve(JSON.stringify([{ id: "s1" }])),
        });
      }
      if (url.startsWith("/api/v1/files/info?")) {
        return Promise.resolve({
          ok: true,
          text: () =>
            Promise.resolve(
              '{"path":"/current/rel","kind":"dir","name":"rel","size":0,"mtime":1}',
            ),
        });
      }
      if (url.startsWith("/api/v1/recent-paths")) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
      }
      return Promise.resolve({
        ok: true,
        text: () => Promise.resolve('{"id":"child-1","cwd":"/current/rel"}'),
      });
    }) as any;

    dom.input.value = "/new ./rel";
    commands.updateSlashMenu();
    await new Promise((r) => setTimeout(r, 10));

    // The preview names the resolved directory, not the raw query.
    assert.equal(
      dom.slashMenu.querySelector(".slash-primary")?.textContent,
      "create task at '~/current/rel'",
    );

    const first = dom.slashMenu.querySelector(".slash-item");
    assert.ok(first, "expected the action row");
    first.dispatchEvent(
      new (globalThis.window as any).MouseEvent("mousedown", { bubbles: true }),
    );
    await new Promise((r) => setTimeout(r, 20));

    assert.ok(
      fetchCalls.some((c) =>
        c.url.includes(
          `/api/v1/files/info?path=${encodeURIComponent("/current/rel")}`,
        ),
      ),
      `expected the task-cwd probe, got: ${JSON.stringify(fetchCalls.map((c) => c.url))}`,
    );
    const createCall = fetchCalls.find(
      (c) =>
        c.url.split("?")[0] === "/api/v1/tasks/s1/create" &&
        c.init?.method === "POST",
    );
    assert.ok(createCall, "the action row must create on click");
    assert.equal(
      JSON.parse(createCall.init.body).cwd,
      "/current/rel",
      "the resolved path must be sent, not the raw query",
    );
  });

  it("/new action row drops the create when navigation generation advances during the probe", async () => {
    let releaseInfo!: () => void;
    const infoGate = new Promise<void>((resolve) => {
      releaseInfo = resolve;
    });
    state.taskId = "A";
    state.taskCwd = "/a";
    state.taskCwdDisplay = "~/a";
    globalThis.fetch = (async (url: string, init?: any) => {
      fetchCalls.push({ url, init });
      if (url.split("?")[0] === "/api/v1/tasks" && !init?.method) {
        return new Response(JSON.stringify([{ id: "A" }]), { status: 200 });
      }
      if (url.startsWith("/api/v1/files/info?")) {
        await infoGate;
        return new Response(
          JSON.stringify({
            path: "/a/rel",
            kind: "dir",
            name: "rel",
            size: 0,
            mtime: 1,
          }),
          { status: 200 },
        );
      }
      if (url.startsWith("/api/v1/recent-paths")) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      return new Response('{"id":"child-1","cwd":"/a/rel"}', {
        status: 200,
      });
    }) as any;

    dom.input.value = "/new ./rel";
    commands.updateSlashMenu();
    await new Promise((r) => setTimeout(r, 10));

    const first = dom.slashMenu.querySelector(".slash-item");
    assert.ok(first, "expected the action row");
    first.dispatchEvent(
      new (globalThis.window as any).MouseEvent("mousedown", { bubbles: true }),
    );
    await new Promise((r) => setTimeout(r, 0)); // the probe is in flight
    // Real navigation generation change while the probe is unresolved.
    state.taskSwitchGen++;
    state.taskId = "B";
    state.taskCwd = "/b";
    releaseInfo();
    await new Promise((r) => setTimeout(r, 20));

    const createCall = fetchCalls.find(
      (c) =>
        (c.url.split("?")[0] === "/api/v1/tasks" ||
          /^\/api\/v1\/tasks\/[^/]+\/create$/.test(c.url.split("?")[0])) &&
        c.init?.method === "POST",
    );
    assert.equal(
      createCall,
      undefined,
      "navigating away during the probe must drop the create and send no POST",
    );
    assert.equal(
      state.taskId,
      "B",
      "navigating away during the probe must not reset the newly active task",
    );
  });

  it("/new action row keeps the current view when the launching task is deleted", async () => {
    let releaseInfo!: () => void;
    const infoGate = new Promise<void>((resolve) => {
      releaseInfo = resolve;
    });
    state.taskId = "A";
    state.taskCwd = "/a";
    state.taskCwdDisplay = "~/a";
    globalThis.fetch = (async (url: string, init?: any) => {
      fetchCalls.push({ url, init });
      if (url.split("?")[0] === "/api/v1/tasks/A") {
        // The launching task was deleted while the probe was pending.
        return new Response("{}", { status: 404 });
      }
      if (url.startsWith("/api/v1/files/info?")) {
        await infoGate;
        return new Response(
          JSON.stringify({
            path: "/a/rel",
            kind: "dir",
            name: "rel",
            size: 0,
            mtime: 1,
          }),
          { status: 200 },
        );
      }
      if (url.startsWith("/api/v1/recent-paths")) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      return new Response(JSON.stringify({ error: "Parent task not found" }), {
        status: 400,
      });
    }) as any;

    dom.input.value = "/new ./rel";
    commands.updateSlashMenu();
    await new Promise((r) => setTimeout(r, 10));

    const first = dom.slashMenu.querySelector(".slash-item");
    assert.ok(first, "expected the action row");
    first.dispatchEvent(
      new (globalThis.window as any).MouseEvent("mousedown", { bubbles: true }),
    );
    await new Promise((r) => setTimeout(r, 0)); // the probe is in flight
    // A is deleted; the client falls back to B, whose view is already rendered.
    state.taskId = "B";
    state.taskCwd = "/b";
    dom.messages.innerHTML = '<div class="msg">B view</div>';
    releaseInfo();
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(state.taskId, "B", "must not blank the fallback task");
    assert.match(
      dom.messages.textContent ?? "",
      /B view/,
      "B view must survive",
    );
    assert.match(
      dom.messages.textContent ?? "",
      /launching task no longer exists/,
    );
    assert.equal(state.awaitingNewTask, false);
    assert.equal(state.pendingNewTaskOpId, null);
    assert.equal(
      fetchCalls.some(
        (c) =>
          c.url.split("?")[0] === "/api/v1/tasks" && c.init?.method === "POST",
      ),
      false,
      "a deleted launching task must not reach the create endpoint",
    );
  });

  it("/new action row reports a cwd error without waiting on the task list", async () => {
    let releaseList!: () => void;
    const listGate = new Promise<void>((resolve) => {
      releaseList = resolve;
    });
    let listRequested = false;
    state.taskId = "s1";
    state.taskCwd = "/current";
    state.taskCwdDisplay = "~/current";
    globalThis.fetch = (async (url: string, init?: any) => {
      fetchCalls.push({ url, init });
      if (url.startsWith("/api/v1/files/info?")) {
        return new Response(JSON.stringify({ error: "not found" }), {
          status: 404,
        });
      }
      if (url.split("?")[0] === "/api/v1/tasks" && !init?.method) {
        listRequested = true;
        await listGate;
        return new Response("[]", { status: 200 });
      }
      if (url.startsWith("/api/v1/recent-paths")) {
        return new Response("[]", { status: 200 });
      }
      return new Response('{"id":"child-1"}', { status: 200 });
    }) as any;

    dom.input.value = "/new /missing";
    commands.updateSlashMenu();
    await new Promise((r) => setTimeout(r, 10));

    const first = dom.slashMenu.querySelector(".slash-item");
    assert.ok(first, "expected the action row");
    first.dispatchEvent(
      new (globalThis.window as any).MouseEvent("mousedown", { bubbles: true }),
    );
    await new Promise((r) => setTimeout(r, 0));

    // The cwd error is visible while the liveness list is still pending.
    assert.ok(
      (dom.messages.textContent ?? "").includes(
        "directory not found: '/missing'",
      ),
      `expected the cwd error before the list resolves, got: ${dom.messages.textContent}`,
    );
    assert.equal(
      listRequested,
      false,
      "a definite cwd error must not probe the task list",
    );

    releaseList();
    await new Promise((r) => setTimeout(r, 0));
  });

  it("/view lists cwd, filters locally, and Tab preserves the display path", async () => {
    state.taskCwd = "/work";
    globalThis.fetch = ((url: string, init?: any) => {
      fetchCalls.push({ url, init });
      const data = {
        path: "/work",
        pathDisplay: "~/work",
        parent: "/",
        parentDisplay: "/",
        truncated: false,
        entries: [
          { name: "src", kind: "dir", size: null, mtime: 1 },
          { name: "README.md", kind: "file", size: 20, mtime: 2 },
        ],
      };
      return Promise.resolve({
        ok: true,
        status: 200,
        text: () => Promise.resolve(JSON.stringify(data)),
      });
    }) as any;

    dom.input.value = "/view ";
    commands.updateSlashMenu();
    await new Promise((r) => setTimeout(r, 10));

    assert.equal(
      fetchCalls[0].url,
      `/api/v1/files/list?path=%2Fwork&at=${state.taskId}`,
    );
    assert.match(dom.slashMenu.textContent, /src\//);
    assert.match(dom.slashMenu.textContent, /README\.md/);

    dom.input.value = "/view src";
    commands.updateSlashMenu();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(fetchCalls.length, 1, "leaf filtering must not refetch");
    assert.match(dom.slashMenu.textContent, /src\//);
    assert.doesNotMatch(dom.slashMenu.textContent, /README\.md/);

    commands.handleSlashMenuKey(makeTabEvent());
    assert.equal(dom.input.value, "/view ~/work/src/");
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(
      dom.slashMenu.classList.contains("active"),
      true,
      "folder Tab completion must keep the next directory menu open",
    );
    assert.ok(
      fetchCalls.some(
        (call) =>
          call.url ===
          `/api/v1/files/list?path=~%2Fwork%2Fsrc&at=${state.taskId}`,
      ),
    );
  });

  it("clicking a /view folder drills down exactly one level", async () => {
    state.taskCwd = "/work";
    globalThis.fetch = ((url: string, init?: any) => {
      fetchCalls.push({ url, init });
      const isSrc = url.includes("%2Fwork%2Fsrc");
      const data = isSrc
        ? {
            path: "/work/src",
            pathDisplay: "~/work/src",
            parent: "/work",
            parentDisplay: "~/work",
            truncated: false,
            entries: [{ name: "inner.ts", kind: "file", size: 12, mtime: 1 }],
          }
        : {
            path: "/work",
            pathDisplay: "~/work",
            parent: "/",
            parentDisplay: "/",
            truncated: false,
            entries: [{ name: "src", kind: "dir", size: null, mtime: 1 }],
          };
      return Promise.resolve({
        ok: true,
        status: 200,
        text: () => Promise.resolve(JSON.stringify(data)),
      });
    }) as any;

    dom.input.value = "/view src";
    commands.updateSlashMenu();
    await new Promise((r) => setTimeout(r, 10));
    const folder = [...dom.slashMenu.querySelectorAll(".slash-item")].find(
      (row: any) => row.querySelector(".slash-primary")?.textContent === "src/",
    ) as HTMLElement;
    assert.ok(folder);

    folder.dispatchEvent(new window.MouseEvent("mousedown", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 10));

    assert.equal(dom.input.value, "/view ~/work/src/");
    assert.ok(
      fetchCalls.some(
        (call) =>
          call.url ===
          `/api/v1/files/list?path=~%2Fwork%2Fsrc&at=${state.taskId}`,
      ),
    );
    assert.match(dom.slashMenu.textContent, /inner\.ts/);
  });

  it("Tab rejects a /view row after its task address changes", async () => {
    state.taskId = "view-a";
    state.taskCwd = "/work";
    globalThis.fetch = (async (url: string) => {
      fetchCalls.push({ url });
      return {
        ok: true,
        text: async () =>
          JSON.stringify({
            path: "/work",
            parent: "/",
            truncated: false,
            entries: [{ name: "src", kind: "dir", size: null, mtime: 1 }],
          }),
      };
    }) as any;
    dom.input.value = "/view ";
    commands.updateSlashMenu();
    await new Promise((r) => setTimeout(r, 10));
    state.taskId = "view-b";
    commands.handleSlashMenuKey(makeTabEvent());
    assert.equal(dom.input.value, "/view ");
    assert.equal(dom.slashMenu.classList.contains("active"), false);
  });

  it("uses a view-style @ picker for navigation and Task targets", async () => {
    state.taskId = "api";
    const tasks = [
      {
        id: "root",
        cwd: "/work",
        title: "Root",
        parentId: null,
        workflowStatus: "idle",
      },
      {
        id: "backend",
        cwd: "/work/backend",
        title: "backend",
        parentId: "root",
        workflowStatus: "idle",
      },
      {
        id: "api",
        cwd: "/work/backend/api",
        title: "api",
        parentId: "backend",
        workflowStatus: "running",
      },
      {
        id: "api-unit",
        cwd: "/work/backend/api/unit",
        title: "unit",
        parentId: "api",
        workflowStatus: "idle",
      },
      {
        id: "tests",
        cwd: "/work/backend/tests",
        title: "tests",
        parentId: "backend",
        workflowStatus: "blocked",
      },
      {
        id: "tests-unit",
        cwd: "/work/backend/tests/unit",
        title: "unit",
        parentId: "tests",
        workflowStatus: "idle",
      },
      {
        id: "frontend",
        cwd: "/work/frontend",
        title: "frontend",
        parentId: "root",
        workflowStatus: "done",
      },
    ];
    globalThis.fetch = ((url: string, init?: any) => {
      fetchCalls.push({ url, init });
      if (url.split("?")[0] === "/api/v1/tasks") {
        return Promise.resolve({
          ok: true,
          text: () => Promise.resolve(JSON.stringify(tasks)),
        });
      }
      return Promise.resolve({
        ok: true,
        text: () => Promise.resolve(JSON.stringify({})),
      });
    }) as any;

    dom.input.value = "@";
    commands.updateSlashMenu();
    await new Promise((r) => setTimeout(r, 10));
    assert.match(dom.slashMenu.textContent, /unit/);
    assert.doesNotMatch(dom.slashMenu.textContent, /navigate/);
    assert.doesNotMatch(dom.slashMenu.textContent, /parent · idle/);
    assert.doesNotMatch(dom.slashMenu.textContent, /sibling/);

    // Bare `@` has no resolved target command; Tab starts with the parent
    // target now that it is present in the current directory scope.
    commands.handleSlashMenuKey(makeTabEvent());
    assert.equal(dom.input.value, "@..");

    // The parent path is explicit input rather than a relation shortcut.
    dom.input.value = "@../";
    commands.updateSlashMenu();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(dom.input.value, "@../");
    assert.match(dom.slashMenu.textContent, /tests/);
    assert.doesNotMatch(dom.slashMenu.textContent, /root\/backend/);
    assert.doesNotMatch(dom.slashMenu.textContent, /child/);

    // A typed concrete path prioritizes the target, but also offers its child
    // path as a second browse hint. `tests` is a sibling: navigation only, a
    // message reaches only the parent or a direct child.
    dom.input.value = "@../tests";
    commands.updateSlashMenu();
    await new Promise((r) => setTimeout(r, 10));
    const testsRows = [...dom.slashMenu.querySelectorAll(".slash-item")];
    assert.deepEqual(
      testsRows.map((row: any) => ({
        primary: row.querySelector(".slash-primary")?.textContent,
        secondary: row.querySelector(".slash-secondary")?.textContent,
        prefix: row.querySelector(".slash-prefix")?.textContent,
      })),
      [
        {
          primary: "navigate",
          secondary: undefined,
          prefix: "↵",
        },
        { primary: "..", secondary: "idle", prefix: "" },
        { primary: "unit", secondary: "idle", prefix: "" },
      ],
    );

    // After a target and a space, the hint follows what Enter will do: a
    // sibling is navigation only, the parent can receive a message.
    dom.input.value = "@../tests ";
    commands.updateSlashMenu();
    await new Promise((r) => setTimeout(r, 10));
    assert.match(dom.slashMenu.textContent, /navigation only/);
    assert.doesNotMatch(dom.slashMenu.textContent, /type message to send/);
    dom.input.value = "@.. ";
    commands.updateSlashMenu();
    await new Promise((r) => setTimeout(r, 10));
    assert.match(dom.slashMenu.textContent, /type message to send/);

    // The parent Task is represented by a direct navigate command rather than
    // a duplicate title/browse pair.
    dom.input.value = "@/backend";
    commands.updateSlashMenu();
    await new Promise((r) => setTimeout(r, 10));
    const currentTarget = dom.slashMenu.querySelector(".slash-item");
    assert.ok(currentTarget);
    assert.equal(
      currentTarget.querySelector(".slash-primary")?.textContent,
      "navigate",
    );
    assert.equal(
      currentTarget.querySelector(".slash-secondary")?.textContent,
      "or send a message",
    );

    // Raw Enter dispatch on a browse path reopens the next path layer rather
    // than treating the path as a message target.
    const taskCommand = await import("../public/js/task-command.ts");
    dom.input.value = "@../";
    await taskCommand.executeTaskCommand("@../");
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(dom.input.value, "@../");
    assert.match(dom.slashMenu.textContent, /tests/);

    // Root browse is an ordinary filesystem-style path; no synthetic Root
    // target row is injected into the directory listing.
    dom.input.value = "@/";
    commands.updateSlashMenu();
    await new Promise((r) => setTimeout(r, 10));
    const rootRows = [...dom.slashMenu.querySelectorAll(".slash-item")].map(
      (row: any) => row.querySelector(".slash-primary")?.textContent,
    );
    assert.ok(rootRows.includes("backend/"));
    assert.equal(rootRows.includes("navigate"), false);
    assert.equal(rootRows.includes("."), false);

    // A stale navigation candidate reports a visible error instead of
    // leaking a rejected switch promise.
    dom.input.value = "@/frontend";
    commands.updateSlashMenu();
    await new Promise((r) => setTimeout(r, 10));
    const staleNavigation = dom.slashMenu.querySelector(".slash-item");
    assert.ok(staleNavigation);
    staleNavigation.dispatchEvent(
      new (globalThis.window as any).MouseEvent("mousedown", {
        bubbles: true,
      }),
    );
    await new Promise((r) => setTimeout(r, 10));
    assert.match(dom.messages.textContent, /navigation failed/);
    state.taskId = "api";

    // Prefixes remain useful for the picker, but raw submission requires an
    // exact path and never silently selects the prefix match.
    await taskCommand.executeTaskCommand("@../tes");
    assert.match(
      dom.messages.textContent,
      /Task path is incomplete or not found: '..\/tes'/,
    );

    // An invalid target must not leave a stale selectable menu.
    dom.input.value = "@does-not-exist";
    commands.updateSlashMenu();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(dom.slashMenu.classList.contains("active"), false);
  });

  // -----------------------------------------------------------------------
  // Click: fills input AND executes (tab + enter)
  // -----------------------------------------------------------------------

  it("click on /cancel force-checks the server when frontend state is idle", async () => {
    globalThis.fetch = ((url: string, init?: any) => {
      fetchCalls.push({ url, init });
      return Promise.resolve({
        ok: true,
        text: () =>
          Promise.resolve(JSON.stringify({ ok: true, status: "cancelling" })),
      });
    }) as any;
    state.busy = false;
    dom.input.value = "/cancel";
    commands.updateSlashMenu();

    const item = dom.slashMenu.querySelector(".slash-item");
    assert.ok(item, "cancel menu item should be visible");
    item.dispatchEvent(
      new (globalThis.window as any).MouseEvent("mousedown", { bubbles: true }),
    );
    await new Promise((r) => setTimeout(r, 10));

    const cancelCall = fetchCalls.find((call) => call.url.includes("/cancel"));
    assert.ok(cancelCall, "menu cancel should call the authoritative endpoint");
    assert.equal(cancelCall.url, "/api/v1/tasks/s1/cancel");
    assert.ok(messageLines().includes("^C cancelling…"));
  });

  it("click on notify submenu item executes the command", async () => {
    dom.input.value = "/notify ";
    commands.updateSlashMenu();
    await new Promise((r) => setTimeout(r, 10));
    assert.ok(dom.slashMenu.classList.contains("active"));

    // Simulate click on first item
    const item = dom.slashMenu.querySelector(".slash-item");
    assert.ok(item, "menu should have items");
    const mouseEvent = new (globalThis.window as any).MouseEvent("mousedown", {
      bubbles: true,
    });
    item.dispatchEvent(mouseEvent);

    // handleSlashCommand is async — wait a tick
    await new Promise((r) => setTimeout(r, 10));

    // Should have executed — system message should appear
    const lines = messageLines();
    assert.ok(
      lines.length > 0,
      `click should execute command, got no messages`,
    );
  });

  it("click on config submenu item executes the command", () => {
    state.configOptions = [
      {
        id: "model",
        name: "Model",
        options: [
          { value: "opus", name: "opus" },
          { value: "sonnet", name: "sonnet" },
        ],
      },
    ];
    dom.input.value = "/model ";
    commands.updateSlashMenu();
    assert.ok(dom.slashMenu.classList.contains("active"));

    // Simulate click on first item
    const item = dom.slashMenu.querySelector(".slash-item");
    assert.ok(item, "menu should have items");
    const mouseEvent = new (globalThis.window as any).MouseEvent("mousedown", {
      bubbles: true,
    });
    item.dispatchEvent(mouseEvent);

    // Should have sent a config change via REST PUT
    const putCall = fetchCalls.find(
      (c) =>
        c.url.split("?")[0] === "/api/v1/tasks/s1/config/model" &&
        c.init?.method === "PUT",
    );
    assert.ok(putCall, "click should execute config change via REST");
    const body = JSON.parse(putCall.init.body);
    assert.equal(body.value, "opus");
  });

  it("menu /exit suppresses failed delete cleanup", async () => {
    state.taskId = "s1";
    state.taskCwd = "/tmp/project";
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      globalThis.fetch = ((url: string, init?: any) => {
        fetchCalls.push({ url, init });
        if (
          url.split("?")[0] === "/api/v1/tasks/s1" &&
          init?.method === "DELETE"
        ) {
          return Promise.reject(new Error("delete failed"));
        }
        const respond = (obj: any) =>
          Promise.resolve({
            ok: true,
            status: 200,
            json: () => Promise.resolve(obj),
            text: () => Promise.resolve(JSON.stringify(obj)),
          });
        if (url.split("?")[0] === "/api/v1/tasks" && !init?.method) {
          return respond([{ id: "s1" }]);
        }
        if (url.split("?")[0] === "/api/v1/tasks" && init?.method === "POST") {
          return respond({ id: "new-task" });
        }
        return respond({});
      }) as any;

      const exitNode = slashCommands.ROOT.children.find(
        (node: any) => node.name === "/exit",
      );
      assert.ok(exitNode, "expected /exit command node");
      await exitNode.onSelect();
      await new Promise((r) => setTimeout(r, 0));

      assert.deepEqual(unhandled, []);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("@ inside a non-top archived task reads the archived list", async () => {
    const topology = await import("../public/js/task-topology.ts");
    topology.resetTaskTopologyForTest();
    state.taskId = "archived-child";
    topology.setCurrentTask("archived-child", {
      parentId: "archived-top",
      agentId: null,
    });
    // The activation detail read supplies the server fact; the active list
    // deliberately does not contain the viewed task.
    topology.setViewedTaskArchived("archived-child", true);
    const active = [{ id: "active-task", title: "Active", parentId: "root" }];
    const archived = [
      {
        id: "archived-top",
        title: "Archived top",
        cwd: "/work/a",
        parentId: null,
        workflowStatus: "idle",
      },
      {
        id: "archived-child",
        title: "Archived child",
        cwd: "/work/a/child",
        parentId: "archived-top",
        workflowStatus: "idle",
      },
      {
        id: "archived-sibling",
        title: "Archived sibling",
        cwd: "/work/a/sibling",
        parentId: "archived-top",
        workflowStatus: "idle",
      },
      {
        id: "archived-grandchild",
        title: "Archived grandchild",
        cwd: "/work/a/child/grand",
        parentId: "archived-child",
        workflowStatus: "idle",
      },
    ];
    globalThis.fetch = ((url: string, init?: any) => {
      fetchCalls.push({ url, init });
      const body = url === "/api/v1/tasks?archived=true" ? archived : active;
      return Promise.resolve({
        ok: true,
        text: () => Promise.resolve(JSON.stringify(body)),
      });
    }) as any;

    // Load the active list first; it does not contain the viewed task.
    await topology.loadTaskList();
    dom.input.value = "@";
    commands.updateSlashMenu();
    await new Promise((r) => setTimeout(r, 10));

    assert.match(dom.slashMenu.textContent, /Archived grandchild/);
    topology.resetTaskTopologyForTest();
  });
});

describe("inbox consume — switches task via switchToTask", () => {
  let state: any;
  let dom: any;
  let slashCommands: any;
  let fetchCalls: Array<{ url: string; init?: any }>;

  before(async () => {
    setupDOM();
    const stateMod = await import("../public/js/state.ts");
    state = stateMod.state;
    dom = stateMod.dom;
    await import("../public/js/render.ts");
    await import("../public/js/events.ts");
    slashCommands = await import("../public/js/slash-commands.ts");
  });

  after(() => {
    teardownDOM();
  });

  beforeEach(() => {
    resetState(state, dom);
    fetchCalls = [];
    state.taskId = "old-task";
    globalThis.fetch = ((url: string, init?: any) => {
      fetchCalls.push({ url, init });
      const respond = (obj: any) =>
        Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve(obj),
          text: () => Promise.resolve(JSON.stringify(obj)),
        });
      if (url.includes("/messages/") && url.endsWith("/consume")) {
        return respond({ taskId: "new-task", alreadyConsumed: false });
      }
      if (url.split("?")[0] === "/api/v1/tasks/new-task") {
        return respond({
          id: "new-task",
          cwd: "/x",
          title: "from inbox",
          configOptions: [],
          busyKind: null,
        });
      }
      if (url.split("?")[0] === "/api/v1/tasks/new-task/snapshot") {
        return respond({
          version: 1,
          seq: 0,
          task: {},
          runtime: { busy: null },
        });
      }
      if (url.includes("/events")) {
        return respond({
          events: [],
          streaming: { thinking: false, assistant: false },
        });
      }
      return respond({});
    }) as any;
  });

  it("consumeInbox switches task state to the consumed taskId", async () => {
    await slashCommands.consumeInbox({
      id: "m1",
      fromRef: "x",
      title: "t",
      body: "b",
      createdAt: "2026-01-01T00:00:00.000Z",
    } as any);
    assert.equal(state.taskId, "new-task", "should switch to the new task");
    const consumeCall = fetchCalls.find((c) => c.url.endsWith("/consume"));
    assert.ok(consumeCall, "should call consume endpoint");
    assert.deepEqual(JSON.parse(consumeCall.init.body as string), {
      inheritFromTaskId: "old-task",
    });
    const taskCall = fetchCalls.find(
      (c) => c.url.split("?")[0] === "/api/v1/tasks/new-task",
    );
    assert.ok(
      taskCall,
      "should fetch new task metadata (proves switchToTask ran)",
    );
  });
});
