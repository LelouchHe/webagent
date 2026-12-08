import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { resetState, setupDOM, teardownDOM } from "./frontend-setup.ts";

function jsonResp(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function localTask(
  id: string,
  title: string,
  parentId: string | null,
  extra: Record<string, unknown> = {},
) {
  return {
    id,
    cwd: "/hub/work",
    cwdDisplay: "/hub/work",
    title,
    model: null,
    mode: "agent",
    reasoningEffort: null,
    source: parentId === null ? "root" : "user",
    createdAt: "2026-12-01T00:00:00Z",
    lastActiveAt: "2026-12-01T00:00:00Z",
    deletedAt: null,
    parentId,
    workflowStatus: "idle",
    hasUserInput: false,
    agentId: "mock",
    isRoot: parentId === null,
    archived: false,
    ...extra,
  };
}

function remotePlaceholder(
  id: string,
  title: string | null,
  parentId: string,
  host: string,
  extra: { agentId?: string | null; cwd?: string | null } = {},
) {
  return {
    id,
    host,
    parentId,
    title,
    agentId: extra.agentId !== undefined ? extra.agentId : "mock",
    cwd: extra.cwd !== undefined ? extra.cwd : "/owner/only-dir",
  };
}

function detailResponse(input: {
  id: string;
  title: string | null;
  parentId: string | null;
  parentAgentId?: string | null;
  omitParentAgentId?: boolean;
  agentId?: string | null;
  cwd?: string;
  archived?: boolean;
  children?: Array<
    | { id: string; title: string | null; workflowStatus: string }
    | { id: string; title: string | null; host: string }
  >;
}) {
  return {
    id: input.id,
    cwd: input.cwd ?? "/owner/only-dir",
    cwdDisplay: input.cwd ?? "/owner/only-dir",
    parentId: input.parentId,
    ...(input.omitParentAgentId
      ? {}
      : { parentAgentId: input.parentAgentId ?? null }),
    agentId: input.agentId !== undefined ? input.agentId : "mock",
    title: input.title,
    source: "host",
    model: null,
    mode: "agent",
    workflowStatus: "idle",
    archived: input.archived ?? true,
    configOptions: [],
    children: input.children ?? [],
  };
}

const tick = () => new Promise<void>((r) => setTimeout(r, 15));

describe("PR ③: browser @ navigation on hub & remote tasks and bare create", () => {
  let state: any;
  let dom: any;
  let commands: any;
  let taskCommand: any;
  let topology: any;
  let directory: any;
  let taskNavigation: any;

  let hubListEntries: unknown[];
  let archivedListEntries: unknown[];
  let failArchivedList: boolean;
  let detailsById: Map<string, ReturnType<typeof detailResponse>>;
  let detailReadCounts: Map<string, number>;
  let fileInfoProbes: string[];
  let createPosts: Array<Record<string, unknown>>;
  let switchedTo: string[];
  let deleteHandler: ((id: string) => Promise<Response> | Response) | null;
  let taskActions: typeof import("../public/js/task-actions.ts");
  let eventsMod: typeof import("../public/js/events.ts");
  let relations: typeof import("../public/js/task-relations.ts");

  before(async () => {
    setupDOM();
    const stateMod = await import("../public/js/state.ts");
    state = stateMod.state;
    dom = stateMod.dom;
    await import("../public/js/render.ts");
    commands = await import("../public/js/commands.ts");
    taskCommand = await import("../public/js/task-command.ts");
    topology = await import("../public/js/task-topology.ts");
    directory = await import("../public/js/agent-directory.ts");
    taskNavigation = await import("../public/js/task-navigation.ts");
    taskActions = await import("../public/js/task-actions.ts");
    eventsMod = await import("../public/js/events.ts");
    relations = await import("../public/js/task-relations.ts");
  });

  after(() => {
    teardownDOM();
  });

  beforeEach(() => {
    resetState(state, dom);
    commands.__resetCommandsForTest();
    topology.resetTaskTopologyForTest();
    taskCommand.resetArchivedTaskListSourceForTest();

    hubListEntries = [
      localTask("root-hub", "root", null),
      localTask("p-hub", "HubParent", "root-hub"),
      localTask("hub-sib", "HubSibling", "p-hub"),
      remotePlaceholder("r1-owner", "R1Title", "p-hub", "owner"),
    ];
    archivedListEntries = [];
    failArchivedList = false;
    deleteHandler = null;
    detailsById = new Map([
      [
        "p-hub",
        detailResponse({
          id: "p-hub",
          title: "HubParent",
          parentId: "root-hub",
          cwd: "/hub/work",
          archived: false,
          children: [
            { id: "hub-sib", title: "HubSibling", workflowStatus: "idle" },
            { id: "r1-owner", title: "R1Title", host: "owner" },
          ],
        }),
      ],
      [
        "r1-owner",
        detailResponse({
          id: "r1-owner",
          title: "R1Title",
          parentId: "p-hub",
          cwd: "/owner/only-dir",
          archived: true,
          children: [
            { id: "r1-sub", title: "OwnerSub", workflowStatus: "idle" },
            { id: "r2-owner2", title: "R2Chain", host: "owner2" },
          ],
        }),
      ],
      [
        "r2-owner2",
        detailResponse({
          id: "r2-owner2",
          title: "R2Chain",
          parentId: "r1-owner",
          cwd: "/owner2/only-dir",
          archived: true,
          children: [
            { id: "r2-leaf", title: "ChainLeaf", workflowStatus: "idle" },
          ],
        }),
      ],
      [
        "r1-sub",
        detailResponse({
          id: "r1-sub",
          title: "OwnerSub",
          parentId: "r1-owner",
          cwd: "/owner/only-dir",
          archived: true,
        }),
      ],
      [
        "hub-sib",
        detailResponse({
          id: "hub-sib",
          title: "HubSibling",
          parentId: "p-hub",
          cwd: "/hub/work",
          archived: false,
        }),
      ],
      [
        "r2-leaf",
        detailResponse({
          id: "r2-leaf",
          title: "ChainLeaf",
          parentId: "r2-owner2",
          cwd: "/owner2/only-dir",
          archived: true,
        }),
      ],
    ]);
    detailReadCounts = new Map();
    fileInfoProbes = [];
    createPosts = [];
    switchedTo = [];

    const buildSnapshotResp = (id: string): Response => {
      const d = detailsById.get(id);
      return jsonResp({
        version: 1,
        seq: 1,
        task: {
          id,
          title: d?.title ?? null,
          cwd: d?.cwd ?? "/work",
          cwdDisplay: d?.cwdDisplay ?? "/work",
          model: null,
          mode: "agent",
          agentId: d?.agentId ?? "mock",
          createdAt: "2026-12-01T00:00:00Z",
          lastEventSeq: 0,
        },
        runtime: {
          busy: null,
          pendingPermissions: [],
          streaming: null,
          plan: [],
          contextUsage: null,
        },
        streaming: null,
        configOptions: [],
        imageReferences: [],
        agentCommands: { epoch: "ep-1", revision: 0, commands: [] },
      });
    };

    const handleTaskGet = (url: string): Response | null => {
      const snap = /^\/api\/v1\/tasks\/([^/?]+)\/snapshot/.exec(url);
      if (snap) return buildSnapshotResp(decodeURIComponent(snap[1]));
      if (/^\/api\/v1\/tasks\/([^/?]+)\/events/.test(url)) {
        return jsonResp({ events: [], hasMore: false });
      }
      const warm = /^\/api\/v1\/tasks\/([^/?]+)\?warm=1$/.exec(url);
      if (warm) {
        const id = decodeURIComponent(warm[1]);
        switchedTo.push(id);
        const found = detailsById.get(id);
        return found
          ? jsonResp(found)
          : jsonResp({ error: "Task not found", code: "task_not_routed" }, 404);
      }
      const detail = /^\/api\/v1\/tasks\/([^/?]+)$/.exec(url);
      if (detail) {
        const id = decodeURIComponent(detail[1]);
        detailReadCounts.set(id, (detailReadCounts.get(id) ?? 0) + 1);
        const found = detailsById.get(id);
        return found
          ? jsonResp(found)
          : jsonResp({ error: "Task not found", code: "task_not_routed" }, 404);
      }
      return null;
    };

    globalThis.fetch = (async (input: any, init?: any) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      const method = (init?.method ?? "GET").toUpperCase();

      if (url === "/api/v1/tasks" && method === "GET") {
        return jsonResp(hubListEntries);
      }
      if (url === "/api/v1/tasks?archived=true" && method === "GET") {
        if (failArchivedList) {
          return jsonResp({ error: "archived unavailable" }, 403);
        }
        return jsonResp(archivedListEntries);
      }
      const createMatch = /^\/api\/v1\/tasks\/([^/?]+)\/create$/.exec(
        url.split("?")[0],
      );
      if (createMatch && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<
          string,
          unknown
        >;
        createPosts.push({
          ...body,
          _url: url,
          _parentId: decodeURIComponent(createMatch[1]),
        });
        return jsonResp({ taskId: "created-1", ...body }, 201);
      }
      if (url.startsWith("/api/v1/files/info")) {
        fileInfoProbes.push(url);
        return jsonResp({ error: "Not found" }, 404);
      }
      if (method === "DELETE") {
        const del = /^\/api\/v1\/tasks\/([^/?]+)$/.exec(url);
        if (del && deleteHandler) {
          return deleteHandler(decodeURIComponent(del[1]));
        }
      }
      if (method === "GET") {
        const handled = handleTaskGet(url);
        if (handled) return handled;
      }
      return jsonResp({});
    }) as any;
  });

  function menuRows(): string[] {
    return Array.from(
      dom.slashMenu.querySelectorAll(".slash-item .slash-primary"),
    ).map((el: any) => el.textContent.trim());
  }

  async function openMenuAndWait(
    value: string,
    expectedSubstring: string,
  ): Promise<void> {
    dom.input.value = value;
    commands.updateSlashMenu();
    for (let i = 0; i < 30; i++) {
      if (dom.slashMenu.textContent.includes(expectedSubstring)) return;
      await tick();
    }
  }

  function clickMenuRow(primary: string): void {
    const row = Array.from(dom.slashMenu.querySelectorAll(".slash-item")).find(
      (el: any) =>
        el.querySelector(".slash-primary")?.textContent?.trim() === primary,
    ) as any;
    assert.ok(row, `expected menu row '${primary}'`);
    row.dispatchEvent(
      new (globalThis.window as any).MouseEvent("mousedown", { bubbles: true }),
    );
  }

  async function waitForMenuSubstring(
    expectedSubstring: string,
  ): Promise<void> {
    for (let i = 0; i < 30; i++) {
      if (dom.slashMenu.textContent.includes(expectedSubstring)) return;
      await tick();
    }
  }

  it("includes R1 remote child placeholder in hub @ candidates and /switch", async () => {
    state.taskId = "p-hub";
    state.taskCwd = "/hub/work";
    topology.setCurrentTask("p-hub", { parentId: "root-hub", agentId: "mock" });
    topology.setViewedTaskArchived("p-hub", false);

    // @ from hub parent shows local child AND R1 remote child placeholder
    await openMenuAndWait("@", "R1Title/");
    const rows = menuRows();
    assert.ok(rows.includes(".."));
    assert.ok(rows.includes("HubSibling"));
    assert.ok(rows.includes("R1Title/"));

    // Enter on @R1Title navigates to r1-owner
    await taskCommand.executeTaskCommand("@R1Title");
    assert.deepEqual(switchedTo, ["r1-owner"]);

    // /switch includes R1Title placeholder with @owner coordinate
    await openMenuAndWait("/switch ", "R1Title");
    const switchRows = menuRows();
    assert.ok(switchRows.includes("HubSibling"));
    assert.ok(switchRows.includes("R1Title"));
  });

  it("hydrates remote navigation one visible level at a time without waiting on other hosts", async (t) => {
    state.taskId = "p-hub";
    topology.setCurrentTask("p-hub", { parentId: "root-hub", agentId: "mock" });
    detailsById.get("r1-owner")!.workflowStatus = "waiting";
    detailsById.get("r2-owner2")!.workflowStatus = "done";
    detailsById.get("r1-owner")!.children.push({
      id: "slow",
      title: "Slow",
      host: "another-owner",
    });
    const fetch = globalThis.fetch;
    let slowRequested = false;
    let releaseSlow!: () => void;
    const slow = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    t.after(() => {
      releaseSlow();
      globalThis.fetch = fetch;
    });
    globalThis.fetch = async (input, init) => {
      if (input === "/api/v1/tasks/slow") {
        slowRequested = true;
        await slow;
      }
      return fetch(input, init);
    };
    await openMenuAndWait("@", "waiting");
    assert.ok(menuRows().includes("R1Title/"));
    assert.ok(menuRows().includes("HubSibling"));
    assert.match(dom.slashMenu.textContent, /waiting/);
    assert.equal(detailReadCounts.get("r1-owner"), 1);
    assert.equal(detailReadCounts.get("hub-sib"), undefined);
    assert.equal(detailReadCounts.get("r2-owner2"), undefined);

    await openMenuAndWait("@R1Title/", "done");
    assert.ok(menuRows().includes("OwnerSub"));
    assert.ok(menuRows().includes("Slow"));
    assert.ok(slowRequested, "another visible remote read is still pending");
    assert.ok(menuRows().includes("R2Chain/"));
    assert.match(dom.slashMenu.textContent, /done/);
    assert.equal(detailReadCounts.get("r2-owner2"), 1);
    assert.equal(detailReadCounts.get("r2-leaf"), undefined);
    assert.deepEqual(switchedTo, []);

    for (let i = 0; i < menuRows().indexOf("R2Chain/"); i++) {
      commands.handleSlashMenuKey(
        new window.KeyboardEvent("keydown", { key: "ArrowDown" }),
      );
    }
    const selected = () =>
      dom.slashMenu
        .querySelector(".selected .slash-primary")
        ?.textContent.trim();
    assert.equal(selected(), "R2Chain/");
    await topology.loadTaskListFresh();
    await tick();
    assert.equal(
      selected(),
      "R2Chain/",
      "a list refresh must not reset nested selection",
    );

    await taskCommand.executeTaskCommand("@R1Title/R2Chain/ChainLeaf");
    assert.deepEqual(switchedTo, ["r2-leaf"]);
  });

  it("keeps navigation available while an exact target's child list is slow or unavailable", async (t) => {
    state.taskId = "p-hub";
    topology.setCurrentTask("p-hub", { parentId: "root-hub", agentId: "mock" });
    const fetch = globalThis.fetch;
    let finish!: (response: Response) => void;
    const detail = new Promise<Response>((resolve) => {
      finish = resolve;
    });
    t.after(() => {
      finish(jsonResp({ error: "Peer unavailable" }, 502));
      globalThis.fetch = fetch;
    });
    globalThis.fetch = async (input, init) =>
      input === "/api/v1/tasks/r2-owner2" ? detail : fetch(input, init);

    await openMenuAndWait("@R1Title/R2Chain", "navigate");
    assert.ok(
      menuRows().includes("navigate"),
      "navigate before the child list arrives",
    );
    assert.ok(menuRows().includes(".."));
    finish(jsonResp({ error: "Peer unavailable" }, 502));
    await tick();
    assert.ok(
      menuRows().includes("navigate"),
      "navigate after the child list fails",
    );
    assert.ok(menuRows().includes(".."));
  });

  it("shows a local sibling's children from a remote view, even when its summary has no host", async () => {
    state.taskId = "r1-owner";
    topology.setCurrentTask("r1-owner", { parentId: "p-hub", agentId: "mock" });
    topology.setViewedTaskArchived("r1-owner", true);
    detailsById.get("hub-sib")!.children.push({
      id: "hub-leaf",
      title: "HubLeaf",
      workflowStatus: "idle",
    });

    await openMenuAndWait("@../", "HubSibling/");
    assert.ok(menuRows().includes("HubSibling/"));
    assert.equal(detailReadCounts.get("hub-sib"), 1);
    assert.equal(detailReadCounts.get("hub-leaf"), undefined);
    assert.deepEqual(switchedTo, []);
  });

  it("clicking an expandable cross-host sibling row browses its layer instead of navigating [behavior proof]", async () => {
    state.taskId = "hub-sib";
    state.taskCwd = "/hub/work";
    topology.setCurrentTask("hub-sib", { parentId: "p-hub", agentId: "mock" });
    topology.setViewedTaskArchived("hub-sib", false);

    await openMenuAndWait("@../", "R1Title/");
    assert.deepEqual(menuRows(), ["..", "HubSibling", "R1Title/"]);

    // Selecting the navigation-only expandable row must never show a send hint.
    commands.handleSlashMenuKey({ key: "ArrowDown", preventDefault() {} });
    commands.handleSlashMenuKey({ key: "ArrowDown", preventDefault() {} });
    const selected = dom.slashMenu.querySelector(".slash-item.selected");
    assert.equal(
      selected?.querySelector(".slash-primary")?.textContent?.trim(),
      "R1Title/",
    );
    assert.equal(
      selected?.querySelector(".slash-prefix")?.textContent?.trim(),
      "›",
    );
    assert.doesNotMatch(
      selected?.querySelector(".slash-secondary")?.textContent ?? "",
      /type message to send|or send a message/,
    );

    clickMenuRow("R1Title/");
    await waitForMenuSubstring("OwnerSub");

    assert.deepEqual(switchedTo, []);
    assert.equal(dom.input.value, "@../R1Title");
    assert.equal(dom.slashMenu.classList.contains("active"), true);
    assert.deepEqual(menuRows(), ["navigate", "..", "OwnerSub", "R2Chain/"]);
    assert.doesNotMatch(
      dom.slashMenu.textContent ?? "",
      /type message to send|or send a message/,
    );
  });

  it("clicking a navigation-only leaf row still navigates immediately", async () => {
    state.taskId = "r1-owner";
    state.taskCwd = "/owner/only-dir";
    topology.setCurrentTask("r1-owner", { parentId: "p-hub", agentId: "mock" });
    topology.setViewedTaskArchived("r1-owner", true);

    await openMenuAndWait("@../", "HubSibling");
    assert.ok(menuRows().includes("HubSibling"));
    assert.ok(!menuRows().includes("HubSibling/"));

    clickMenuRow("HubSibling");
    for (let i = 0; i < 30 && switchedTo.length === 0; i++) {
      await tick();
    }

    assert.deepEqual(switchedTo, ["hub-sib"]);
    assert.equal(dom.input.value, "");
    assert.equal(dom.slashMenu.classList.contains("active"), false);
  });

  it("navigates remote R1 children, @.., siblings, and absolute / from hub Root despite remote archived=true", async () => {
    state.taskId = "r1-owner";
    state.taskCwd = "/owner/only-dir";
    topology.setCurrentTask("r1-owner", { parentId: "p-hub", agentId: "mock" });
    topology.setViewedTaskArchived("r1-owner", true);

    // 1) @ lists remote detail children (OwnerSub, R2Chain) and ..
    await openMenuAndWait("@", "R2Chain/");
    const rows = menuRows();
    assert.ok(rows.includes(".."));
    assert.ok(rows.includes("OwnerSub"));
    assert.ok(rows.includes("R2Chain/"));

    // 2) Re-reads remote detail when candidates are built so new children show up
    const readsBefore = detailReadCounts.get("r1-owner") ?? 0;
    detailsById.get("r1-owner")!.children.push({
      id: "r1-fresh",
      title: "FreshChild",
      workflowStatus: "idle",
    });
    dom.input.value = "";
    commands.updateSlashMenu();
    await openMenuAndWait("@", "FreshChild");
    assert.ok((detailReadCounts.get("r1-owner") ?? 0) > readsBefore);
    assert.ok(menuRows().includes("FreshChild"));

    // 3) Enter on direct child by relative name navigates to it
    await taskCommand.executeTaskCommand("@OwnerSub");
    assert.deepEqual(switchedTo, ["r1-sub"]);

    // Restore viewed task to r1-owner before testing siblings & @.. & @/
    state.taskId = "r1-owner";
    topology.setCurrentTask("r1-owner", { parentId: "p-hub", agentId: "mock" });
    topology.setViewedTaskArchived("r1-owner", true);

    // 4) @../ lists siblings from parent's detail children (HubSibling)
    await openMenuAndWait("@../", "HubSibling");
    assert.ok(menuRows().includes("HubSibling"));

    // Expand @../ keeps relative ../
    await taskCommand.executeTaskCommand("@../");
    assert.equal(dom.input.value, "@../");

    // Enter on @../HubSibling navigates to hub-sib
    await taskCommand.executeTaskCommand("@../HubSibling");
    assert.deepEqual(switchedTo, ["r1-sub", "hub-sib"]);

    // Restore viewed task to r1-owner before @..
    state.taskId = "r1-owner";
    topology.setCurrentTask("r1-owner", { parentId: "p-hub", agentId: "mock" });
    topology.setViewedTaskArchived("r1-owner", true);

    // 5) @.. from R1 opens hub parent p-hub by id
    await taskCommand.executeTaskCommand("@..");
    assert.deepEqual(switchedTo, ["r1-sub", "hub-sib", "p-hub"]);

    // Restore viewed task to r1-owner before @/
    state.taskId = "r1-owner";
    topology.setCurrentTask("r1-owner", { parentId: "p-hub", agentId: "mock" });
    topology.setViewedTaskArchived("r1-owner", true);

    // 6) Absolute / resolves from hub list's local Root (NOT owner's archived tree!)
    await openMenuAndWait("@/", "HubParent");
    assert.ok(menuRows().includes("HubParent/"));
    await taskCommand.executeTaskCommand("@/HubParent");
    assert.deepEqual(switchedTo, ["r1-sub", "hub-sib", "p-hub", "p-hub"]);
  });

  it("climbs from a round-trip task to its external parent with Enter and Tab [behavior proof]", async (t) => {
    // R1 (on owner) created rt-c back on this hub. Here rt-c is an archived
    // top with no local parent; only its detail names R1.
    archivedListEntries = [
      localTask("rt-c", "RoundTrip", null, {
        isRoot: false,
        source: "agent",
        archived: true,
      }),
      localTask("local-child", "LocalChild", "rt-c", { archived: true }),
      localTask("local-grandchild", "LocalGrandchild", "local-child", {
        archived: true,
      }),
    ];
    detailsById.set(
      "rt-c",
      detailResponse({
        id: "rt-c",
        title: "RoundTrip",
        parentId: "r1-owner",
        cwd: "/hub/work",
        archived: true,
        children: [
          { id: "local-child", title: "LocalChild", workflowStatus: "idle" },
        ],
      }),
    );
    detailsById
      .get("r1-owner")!
      .children.push({ id: "rt-c", title: "RoundTrip", host: "hub" });
    const view = (): void => {
      state.taskId = "rt-c";
      topology.setCurrentTask("rt-c", {
        parentId: "r1-owner",
        agentId: "mock",
      });
      topology.setViewedTaskArchived("rt-c", true);
      // Activation already knows the parent, even if the mark refresh
      // has not returned yet.
      relations.setRelationsView(null);
    };

    view();
    let releaseParent!: () => void;
    const parentReady = new Promise<void>((resolve) => {
      releaseParent = resolve;
    });
    const fetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      if (input === "/api/v1/tasks/r1-owner") await parentReady;
      return fetch(input, init);
    };
    t.after(() => {
      releaseParent();
      globalThis.fetch = fetch;
    });
    await openMenuAndWait("@", "LocalChild");
    assert.ok(
      menuRows().includes("LocalChild/"),
      "local children are immediately browsable",
    );
    releaseParent();
    for (let i = 0; i < 30 && !menuRows().includes(".."); i++) await tick();
    assert.ok(menuRows().includes(".."), "external parent appears when read");
    assert.ok(
      menuRows().includes("LocalChild/"),
      "the parent does not replace the local subtree",
    );

    await openMenuAndWait("@../", "OwnerSub");
    assert.ok(
      menuRows().includes("OwnerSub"),
      "Tab lists the parent's children",
    );

    await taskCommand.executeTaskCommand("@..");
    assert.deepEqual(switchedTo, ["r1-owner"]);

    view();
    await taskCommand.executeTaskCommand("@../..");
    assert.deepEqual(switchedTo, ["r1-owner", "p-hub"]);
  });

  it("supports @.. and direct children from chain R2 on owner2", async () => {
    state.taskId = "r2-owner2";
    state.taskCwd = "/owner2/only-dir";
    topology.setCurrentTask("r2-owner2", {
      parentId: "r1-owner",
      agentId: "mock",
    });

    topology.setViewedTaskArchived("r2-owner2", true);

    await openMenuAndWait("@", "ChainLeaf");
    assert.ok(menuRows().includes(".."));
    assert.ok(menuRows().includes("ChainLeaf"));

    assert.equal(detailReadCounts.get("p-hub") ?? 0, 0);
    await openMenuAndWait("@..", "OwnerSub");
    assert.ok(menuRows().includes(".."), "R1's parent is another level up");
    assert.ok((detailReadCounts.get("p-hub") ?? 0) > 0);
    assert.equal(detailReadCounts.get("root-hub") ?? 0, 0);

    for (const key of ["ArrowDown", "Tab"]) {
      commands.handleSlashMenuKey(
        new window.KeyboardEvent("keydown", { key, cancelable: true }),
      );
    }
    assert.equal(dom.input.value, "@../..");
    assert.deepEqual(switchedTo, []);
    await taskCommand.executeTaskCommand(dom.input.value);
    assert.deepEqual(switchedTo, ["p-hub"]);
    state.taskId = "r2-owner2";
    topology.setCurrentTask("r2-owner2", {
      parentId: "r1-owner",
      agentId: "mock",
    });
    topology.setViewedTaskArchived("r2-owner2", true);
    await taskCommand.executeTaskCommand("@../.. do not send");
    assert.deepEqual(switchedTo, ["p-hub"]);
    assert.match(dom.messages.textContent, /is navigation/);

    await openMenuAndWait("@../..", "(parent unavailable)");
    assert.ok(menuRows().includes(".. (parent unavailable)"));

    // Sibling of R2 comes from R1's detail children (OwnerSub)
    await openMenuAndWait("@../", "OwnerSub");
    assert.ok(menuRows().includes("OwnerSub"));

    // @.. from R2 opens R1 on owner
    await taskCommand.executeTaskCommand("@..");
    assert.deepEqual(switchedTo, ["p-hub", "r1-owner"]);

    // Restore viewed task to r2-owner2 before entering ChainLeaf
    state.taskId = "r2-owner2";
    topology.setCurrentTask("r2-owner2", {
      parentId: "r1-owner",
      agentId: "mock",
    });
    topology.setViewedTaskArchived("r2-owner2", true);

    // Enter on direct child ChainLeaf opens r2-leaf
    await taskCommand.executeTaskCommand("@ChainLeaf");
    assert.deepEqual(switchedTo, ["p-hub", "r1-owner", "r2-leaf"]);
  });

  it("does not turn a completed task title into the @! marker", async () => {
    hubListEntries.push(
      localTask("bang-review", "!review", "root-hub"),
      localTask("plain-review", "review", "root-hub"),
    );
    state.taskId = "root-hub";
    await openMenuAndWait("@", "!review");
    const index = menuRows().indexOf("!review");
    assert.ok(index >= 0);
    for (const key of [...Array<string>(index).fill("ArrowDown"), "Tab"]) {
      commands.handleSlashMenuKey(
        new window.KeyboardEvent("keydown", { key, cancelable: true }),
      );
    }

    const originalFetch = globalThis.fetch;
    const targets: string[] = [];
    globalThis.fetch = async (input, init) => {
      if (
        typeof input === "string" &&
        input.endsWith("/messages") &&
        init?.method === "POST" &&
        typeof init.body === "string"
      ) {
        targets.push(JSON.parse(init.body).targetTaskId);
        return jsonResp({ messageId: "sent" }, 202);
      }
      return originalFetch(input, init);
    };
    try {
      await taskCommand.executeTaskCommand(`${dom.input.value} Please review`);
      assert.deepEqual(targets, ["bang-review"]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("keeps local ancestor completions relative unless the input starts at Root", async () => {
    state.taskId = "hub-sib";
    topology.setCurrentTask("hub-sib", { parentId: "p-hub", agentId: "mock" });

    for (const [input, expected] of [
      ["@..", "@../.."],
      ["@/HubParent", "@/."],
    ]) {
      await openMenuAndWait(input, "navigate");
      for (const key of ["ArrowDown", "Tab"]) {
        commands.handleSlashMenuKey(
          new window.KeyboardEvent("keydown", { key, cancelable: true }),
        );
      }
      assert.equal(dom.input.value, expected);
    }
    assert.deepEqual(switchedTo, []);
  });

  it("skips hub cwd probe for bare + and bare /new on a remote task with an owner-only cwd, while + <path> still probes", async () => {
    state.taskId = "r1-owner";
    state.taskCwd = "/owner/only-dir";
    topology.setCurrentTask("r1-owner", { parentId: "p-hub", agentId: "mock" });
    topology.setViewedTaskArchived("r1-owner", true);

    // Bare +title does NOT probe /api/v1/files/info on hub and posts to /api/v1/tasks/r1-owner/create
    await taskCommand.executeTaskCommand("+subtask");
    assert.equal(fileInfoProbes.length, 0, "bare + skips hub cwd probe");
    assert.equal(createPosts.length, 1);
    assert.deepEqual(createPosts[0], {
      _url: "/api/v1/tasks/r1-owner/create",
      _parentId: "r1-owner",
      cwd: "/owner/only-dir",
      title: "subtask",
    });

    // Bare /new also skips hub cwd probe
    await commands.handleSlashCommand("/new");
    assert.equal(fileInfoProbes.length, 0, "bare /new skips hub cwd probe");
    assert.equal(createPosts.length, 2);
    assert.equal(createPosts[1]._url, "/api/v1/tasks/r1-owner/create");
    assert.equal(createPosts[1].parentId, undefined);
    assert.equal(createPosts[1].cwd, "/owner/only-dir");

    // Restore viewed task to r1-owner (since /new resets UI for new task)
    state.taskId = "r1-owner";
    state.taskCwd = "/owner/only-dir";

    // + <path> STILL probes cwd on hub as before
    await taskCommand.executeTaskCommand("+withpath /missing-on-hub");
    assert.equal(fileInfoProbes.length, 1, "+ <path> still probes cwd");
    assert.equal(createPosts.length, 2, "failed cwd probe blocks create");
  });

  it("disambiguates same-name local and remote siblings by id in @ fill, intermediate segments, Tab expand, and Enter", async () => {
    hubListEntries = [
      localTask("root-hub", "root", null),
      localTask("local-worker", "Worker", "root-hub"),
      localTask("local-sub", "Sub", "local-worker"),
      remotePlaceholder("remote-worker", "Worker", "root-hub", "owner"),
    ];
    detailsById.set(
      "local-worker",
      detailResponse({
        id: "local-worker",
        title: "Worker",
        parentId: "root-hub",
        cwd: "/hub/work",
        archived: false,
      }),
    );
    detailsById.set(
      "local-sub",
      detailResponse({
        id: "local-sub",
        title: "Sub",
        parentId: "local-worker",
        cwd: "/hub/work",
        archived: false,
      }),
    );
    detailsById.set(
      "remote-worker",
      detailResponse({
        id: "remote-worker",
        title: "Worker",
        parentId: "root-hub",
        omitParentAgentId: true,
        cwd: "/owner/work",
        archived: false,
      }),
    );

    state.taskId = "root-hub";
    topology.setCurrentTask("root-hub", { parentId: null, agentId: null });
    topology.setViewedTaskArchived("root-hub", false);

    // Open @ under Root: both Worker rows display title but fill by distinct id
    await openMenuAndWait("@", "Worker");
    const primaryTexts = menuRows();
    assert.ok(primaryTexts.includes("Worker/"), "local Worker shows title/");
    assert.ok(primaryTexts.includes("Worker"), "remote Worker shows title");

    const localIdx = primaryTexts.indexOf("Worker/");
    const remoteIdx = primaryTexts.indexOf("Worker");
    assert.notEqual(localIdx, -1);
    assert.notEqual(remoteIdx, -1);

    // Select local Worker via Tab; the relative fill disambiguates by id.
    for (let i = 0; i < localIdx; i++) {
      commands.handleSlashMenuKey(
        new window.KeyboardEvent("keydown", { key: "ArrowDown" }),
      );
    }
    commands.handleSlashMenuKey(
      new window.KeyboardEvent("keydown", { key: "Tab" }),
    );
    await tick();
    assert.equal(
      dom.input.value,
      "@local-worker",
      "local Worker fills by id without trailing space",
    );

    // Expanding via / lists Sub, whose fill uses the colliding intermediate segment by id
    await openMenuAndWait("@/local-worker/", "Sub");
    const subTexts = menuRows();
    const subIdx = subTexts.indexOf("Sub");
    assert.notEqual(subIdx, -1, "Sub listed under expanded local Worker");
    for (let i = 0; i < subIdx; i++) {
      commands.handleSlashMenuKey(
        new window.KeyboardEvent("keydown", { key: "ArrowDown" }),
      );
    }
    commands.handleSlashMenuKey(
      new window.KeyboardEvent("keydown", { key: "Tab" }),
    );
    await tick();
    assert.equal(
      dom.input.value,
      "@/local-worker/Sub",
      "intermediate colliding segment uses id",
    );

    // Enter on local Worker's fill navigates to local-worker (not ambiguous!)
    await taskCommand.executeTaskCommand("@local-worker");
    assert.deepEqual(switchedTo, ["local-worker"]);

    // From Root, remote Worker also fills a relative path by id.
    state.taskId = "root-hub";
    switchedTo = [];
    await openMenuAndWait("@", "Worker");
    const texts2 = menuRows();
    const remoteIdx2 = texts2.indexOf("Worker");
    for (let i = 0; i < remoteIdx2; i++) {
      commands.handleSlashMenuKey(
        new window.KeyboardEvent("keydown", { key: "ArrowDown" }),
      );
    }
    commands.handleSlashMenuKey(
      new window.KeyboardEvent("keydown", { key: "Tab" }),
    );
    await tick();
    assert.equal(
      dom.input.value,
      "@remote-worker",
      "remote Worker fills by its own id",
    );
    await taskCommand.executeTaskCommand("@remote-worker");
    assert.deepEqual(switchedTo, ["remote-worker"]);

    // Enter on child under colliding local Worker navigates to local-sub
    state.taskId = "root-hub";
    switchedTo = [];
    await taskCommand.executeTaskCommand("@/local-worker/Sub");
    assert.deepEqual(switchedTo, ["local-sub"]);

    // Trailing-slash expansion expands each colliding id path cleanly to its own id
    state.taskId = "root-hub";
    await taskCommand.executeTaskCommand("@local-worker/");
    assert.equal(dom.input.value, "@local-worker/");
    await taskCommand.executeTaskCommand("@remote-worker/");
    assert.equal(dom.input.value, "@remote-worker/");

    // Typing ambiguous @Worker lists both rows without collapsing to navigate
    await openMenuAndWait("@Worker", "Worker");
    const ambigRows = menuRows();
    assert.ok(ambigRows.includes("Worker/"));
    assert.ok(ambigRows.includes("Worker"));

    await tick();
    const remoteReads = detailReadCounts.get("remote-worker");
    dom.input.value = "@Worker/";
    commands.updateSlashMenu();
    await tick();
    assert.deepEqual(menuRows(), [], "an ambiguous directory is not browsable");
    assert.equal(detailReadCounts.get("remote-worker"), remoteReads);
  });

  it("omitted parentAgentId on external-parent detail triggers parent lookup so matching non-default agent shows no mismatch prefix", async () => {
    directory.installAgentDirectory(
      [{ id: "claude" }, { id: "codex" }],
      "claude",
    );
    detailsById.set(
      "p-codex",
      detailResponse({
        id: "p-codex",
        title: "CodexParent",
        parentId: "root-hub",
        parentAgentId: "claude",
        agentId: "codex",
        cwd: "/hub/codex",
        archived: false,
      }),
    );
    detailsById.set(
      "r1-codex",
      detailResponse({
        id: "r1-codex",
        title: "CodexRemote",
        parentId: "p-codex",
        omitParentAgentId: true,
        agentId: "codex",
        cwd: "/owner/codex",
        archived: false,
      }),
    );

    const status = await taskNavigation.switchToTask("r1-codex");
    assert.equal(status, "switched");
    await tick();

    assert.equal(
      detailReadCounts.get("p-codex"),
      1,
      "browser resolves external parent binding via existing GET /tasks/:parentId",
    );
    assert.deepEqual(topology.parentOf("r1-codex"), {
      parentId: "p-codex",
      agentId: "codex",
      host: null,
    });

    const cwdEl = dom.statusBar.querySelector(
      ".status-cwd",
    ) as HTMLElement | null;
    assert.ok(cwdEl, "status bar renders cwd");
    assert.equal(
      cwdEl.textContent,
      "/owner/codex",
      "no mismatch agent prefix when R1 and external parent P share non-default agent",
    );
    assert.equal(
      cwdEl.querySelector(".status-agent"),
      null,
      "no .status-agent mismatch badge rendered",
    );
  });

  it("does not block remote detail fallback when archived list fetch fails", async () => {
    failArchivedList = true;
    state.taskId = "r1-owner";
    topology.setCurrentTask("r1-owner", { parentId: "p-hub", agentId: "mock" });
    topology.setViewedTaskArchived("r1-owner", true);

    await openMenuAndWait("@", "OwnerSub");
    const texts = menuRows();
    assert.ok(
      texts.includes(".."),
      "candidates still load .. despite archived list failure",
    );
    assert.ok(
      texts.includes("OwnerSub"),
      "candidates still load detail children",
    );

    await taskCommand.executeTaskCommand("@OwnerSub");
    assert.deepEqual(switchedTo, ["r1-sub"]);
  });

  it("status bar shows @host on R1 and chain R2, nothing on R1 owner-local descendants or hub-local tasks [behavior proof]", async () => {
    directory.installAgentDirectory([{ id: "mock", name: "Mock" }], "mock");
    // External-parent details omit parentAgentId (real server contract from #99).
    detailsById.set(
      "r1-owner",
      detailResponse({
        id: "r1-owner",
        title: "R1Title",
        parentId: "p-hub",
        omitParentAgentId: true,
        cwd: "/owner/only-dir",
        archived: true,
        children: [
          { id: "r1-sub", title: "OwnerSub", workflowStatus: "idle" },
          { id: "r2-owner2", title: "R2Chain", host: "owner2" },
        ],
      }),
    );
    detailsById.set(
      "r2-owner2",
      detailResponse({
        id: "r2-owner2",
        title: "R2Chain",
        parentId: "r1-owner",
        omitParentAgentId: true,
        cwd: "/owner2/only-dir",
        archived: true,
        children: [
          { id: "r2-leaf", title: "ChainLeaf", workflowStatus: "idle" },
        ],
      }),
    );

    // 1. Hub-local task -> no @host prefix
    await taskNavigation.switchToTask("p-hub");
    await tick();
    assert.equal(
      dom.statusBar.querySelector(".status-cwd")?.textContent,
      "/hub/work",
    );

    // 2. Direct remote child R1 (parent p-hub has child { id: r1-owner, host: owner }) -> mock@owner (always shows agent)
    await taskNavigation.switchToTask("r1-owner");
    await tick();
    assert.equal(
      dom.statusBar.querySelector(".status-cwd")?.textContent,
      "mock@owner:/owner/only-dir",
    );
    assert.equal(
      dom.statusBar.querySelector(".status-cwd")?.getAttribute("title"),
      "This task runs on mock@owner",
    );

    // 3. R1's owner-local descendant r1-sub (parent r1-owner has local child r1-sub without host) -> no @host
    await taskNavigation.switchToTask("r1-sub");
    await tick();
    assert.equal(
      dom.statusBar.querySelector(".status-cwd")?.textContent,
      "/owner/only-dir",
    );

    // 4. Chain R2 on owner2 (parent r1-owner has child { id: r2-owner2, host: owner2 }) -> mock@owner2
    await taskNavigation.switchToTask("r2-owner2");
    await tick();
    assert.equal(
      dom.statusBar.querySelector(".status-cwd")?.textContent,
      "mock@owner2:/owner2/only-dir",
    );
    assert.equal(
      dom.statusBar.querySelector(".status-cwd")?.getAttribute("title"),
      "This task runs on mock@owner2",
    );
  });

  it("/switch uses hub-relative agent@host:cwd for remote placeholders and local rows (including viewing R1's owner-local child and duplicate neighbor aliases) [behavior proof]", async () => {
    directory.installAgentDirectory(
      [
        { id: "mock", name: "Mock" },
        { id: "other", name: "Other" },
      ],
      "mock",
    );

    // Load baseline so listLoaded = true
    await topology.loadTaskTree();

    // 1. From hub-local task p-hub (agent "mock"), /switch shows:
    //    - R1Title (same agent "mock", host "owner", cwd "/owner/only-dir") -> "@owner:/owner/only-dir", empty time cell
    //    - HubSibling (local, same agent "mock", cwd "/work") -> "/work" (no @host)
    await taskNavigation.switchToTask("p-hub");
    await tick();
    await openMenuAndWait("/switch ", "R1Title");
    const itemsFromHub = Array.from<HTMLElement>(
      dom.slashMenu.querySelectorAll(".slash-item"),
    );
    const r1FromHub = itemsFromHub.find(
      (el) =>
        el.querySelector(".slash-primary")?.textContent.trim() === "R1Title",
    );
    assert.ok(r1FromHub, "/switch must list R1 placeholder");
    assert.equal(
      r1FromHub.querySelector(".slash-path")?.textContent,
      "@owner:/owner/only-dir",
      "/switch from hub-local task must label R1 placeholder @owner:/owner/only-dir",
    );
    assert.equal(
      r1FromHub.querySelector(".slash-secondary")?.textContent ?? "",
      "",
      "remote placeholder leaves time cell empty",
    );
    const hubSibFromHub = itemsFromHub.find(
      (el) =>
        el.querySelector(".slash-primary")?.textContent.trim() === "HubSibling",
    );
    assert.ok(hubSibFromHub);
    assert.equal(
      hubSibFromHub.querySelector(".slash-path")?.textContent,
      "/hub/work",
      "local rows never show @host",
    );

    // 2. Viewing D (r1-sub, owner-local child of R1) leaves R1 row as agent@owner:cwd
    //    (not a same-host omission) and hub-local rows have no @host.
    hubListEntries = [
      localTask("root-hub", "root", null),
      localTask("p-hub", "HubParent", "root-hub"),
      localTask("hub-sib", "HubSibling", "p-hub"),
      remotePlaceholder("r1-owner", "R1Title", "p-hub", "owner", {
        agentId: "other",
        cwd: "/owner/only-dir",
      }),
    ];
    dom.input.value = "";
    commands.updateSlashMenu();
    await taskNavigation.switchToTask("r1-sub");
    await topology.loadTaskTree();
    await tick();
    await openMenuAndWait("/switch ", "R1Title");
    const itemsFromSub = Array.from<HTMLElement>(
      dom.slashMenu.querySelectorAll(".slash-item"),
    );
    const r1FromSub = itemsFromSub.find(
      (el) =>
        el.querySelector(".slash-primary")?.textContent.trim() === "R1Title",
    );
    assert.ok(r1FromSub);
    assert.equal(
      r1FromSub.querySelector(".slash-path")?.textContent,
      "other@owner:/owner/only-dir",
      "viewing owner-local child D must still show hub-relative agent@host:cwd for R1",
    );
    assert.equal(
      r1FromSub.querySelector(".slash-secondary")?.textContent ?? "",
      "",
      "remote placeholder leaves time cell empty",
    );
    const hubRowFromSub = itemsFromSub.find(
      (el) =>
        el.querySelector(".slash-primary")?.textContent.trim() === "HubParent",
    );
    assert.ok(hubRowFromSub);
    assert.equal(
      hubRowFromSub.querySelector(".slash-path")?.textContent,
      "/hub/work",
      "local rows never show @host even when viewing a remote descendant",
    );

    // 3. Chain with a duplicate neighbor alias (owner -> owner2 also aliased "owner" on owner):
    //    viewing r2-dup must not suppress or mislabel hub's R1 placeholder "@owner".
    detailsById.set(
      "r1-owner",
      detailResponse({
        id: "r1-owner",
        title: "R1Title",
        parentId: null,
        cwd: "/owner/only-dir",
        archived: true,
        children: [{ id: "r2-dup", title: "DupChain", host: "owner" }],
      }),
    );
    detailsById.set(
      "r2-dup",
      detailResponse({
        id: "r2-dup",
        title: "DupChain",
        parentId: null,
        cwd: "/owner2/dup-dir",
        archived: true,
      }),
    );
    await taskNavigation.switchToTask("r1-owner");
    await tick();
    await taskNavigation.switchToTask("r2-dup");
    await topology.loadTaskTree();
    await tick();
    dom.input.value = "";
    commands.updateSlashMenu();
    await openMenuAndWait("/switch ", "R1Title");
    const itemsFromDup = Array.from<HTMLElement>(
      dom.slashMenu.querySelectorAll(".slash-item"),
    );
    const r1FromDup = itemsFromDup.find(
      (el) =>
        el.querySelector(".slash-primary")?.textContent.trim() === "R1Title",
    );
    assert.ok(r1FromDup);
    assert.equal(
      r1FromDup.querySelector(".slash-path")?.textContent,
      "other@owner:/owner/only-dir",
      "duplicate neighbor alias on a downstream hop must not suppress hub-relative @host",
    );
  });

  it("placement 201 with non-null parentId refreshes parent detail so status bar shows @host [behavior proof]", async () => {
    directory.installAgentDirectory([{ id: "mock", name: "Mock" }], "mock");
    const stateMod = await import("../public/js/state.ts");
    await taskNavigation.switchToTask("p-hub");
    await tick();

    // Update p-hub detail to include the newly placed remote child.
    const placedId = "r-placed-new";
    detailsById.set(
      "p-hub",
      detailResponse({
        id: "p-hub",
        title: "HubParent",
        parentId: "root-hub",
        cwd: "/hub/work",
        archived: false,
        children: [
          { id: "hub-sib", title: "HubSibling", workflowStatus: "idle" },
          { id: "r1-owner", title: "R1Title", host: "owner" },
          { id: placedId, title: "PlacedChild", host: "owner" },
        ],
      }),
    );
    detailsById.set(
      placedId,
      detailResponse({
        id: placedId,
        title: "PlacedChild",
        parentId: "p-hub",
        parentAgentId: "mock",
        cwd: "/owner/placed-dir",
        archived: false,
      }),
    );

    const prevFetch = globalThis.fetch;
    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (
        url === "/api/v1/tasks/p-hub/create?host=owner" &&
        init?.method === "POST"
      ) {
        return jsonResp(
          {
            id: placedId,
            cwd: "/owner/placed-dir",
            cwdDisplay: "/owner/placed-dir",
            parentId: "p-hub",
            parentAgentId: "mock",
            agentId: "mock",
            title: "PlacedChild",
            model: null,
            thinking: null,
            workflowStatus: "idle",
            source: "manual",
            configOptions: [],
            agentCommands: { epoch: "ep-1", revision: 0, commands: [] },
          },
          201,
        );
      }
      return prevFetch(input, init);
    };

    try {
      await stateMod.createNewTaskRequest({
        cwd: "/owner/placed-dir",
        agentId: "mock",
        host: "owner",
        parentId: "p-hub",
      });
      await tick();
      await tick();
      assert.equal(state.taskId, placedId);
      assert.equal(
        dom.statusBar.querySelector(".status-cwd")?.textContent,
        "mock@owner:/owner/placed-dir",
        "status bar must resolve agent@host via parent detail refresh after placement 201",
      );
      assert.equal(
        dom.statusBar.querySelector(".status-cwd")?.getAttribute("title"),
        "This task runs on mock@owner",
      );
    } finally {
      globalThis.fetch = prevFetch;
    }
  });

  it("@ candidates show owner workflow status, not host, and the next @ re-read shows an updated title", async () => {
    detailsById.get("r1-owner")!.workflowStatus = "waiting";
    await taskNavigation.switchToTask("p-hub");
    await tick();
    await openMenuAndWait("@", "waiting");

    const items = Array.from<HTMLElement>(
      dom.slashMenu.querySelectorAll(".slash-item"),
    );
    const r1Item = items.find(
      (el) =>
        el.querySelector(".slash-primary")?.textContent.trim() === "R1Title/",
    );
    assert.ok(r1Item);
    assert.equal(
      r1Item.querySelector(".slash-secondary")?.textContent ?? "",
      "waiting",
      "the status column comes from the owner's detail",
    );
    assert.ok(
      !r1Item.textContent.includes("owner"),
      "@ candidate must not show host",
    );

    // Simulate owner-side rename synced to hub list placeholder -> next @ re-read shows new title.
    hubListEntries = [
      localTask("root-hub", "root", null),
      localTask("p-hub", "HubParent", "root-hub"),
      localTask("hub-sib", "HubSibling", "p-hub"),
      remotePlaceholder("r1-owner", "RenamedR1", "p-hub", "owner"),
    ];
    dom.input.value = "";
    commands.updateSlashMenu();
    await openMenuAndWait("@", "RenamedR1/");
    assert.ok(menuRows().includes("RenamedR1/"));
  });

  it("/exit on R1 returns browser to logical parent P (normal response, SSE task_deleted first, and lost 200 confirmed via 404 read) [behavior proof]", async () => {
    // 1. Normal DELETE response with parentId: null -> browser uses recorded logical parent p-hub
    await taskNavigation.switchToTask("r1-owner");
    await tick();
    switchedTo.length = 0;
    deleteHandler = (id) =>
      jsonResp({ taskId: id, parentId: null, clientOpId: "op-del-1" }, 200);
    await taskActions.exitCurrentTask();
    await tick();
    assert.equal(state.taskId, "p-hub");

    // 2. SSE task_deleted arrives with parentId: null before HTTP response -> browser navigates to p-hub
    await taskNavigation.switchToTask("r1-owner");
    await tick();
    eventsMod.handleEvent({
      type: "task_deleted",
      taskId: "r1-owner",
      parentId: null,
      clientOpId: "op-sse-first",
    });
    await tick();
    await tick();
    assert.equal(state.taskId, "p-hub");

    // 3. Lost 200 (routed retry gets 404) -> browser confirms task is gone via GET 404 and leaves to p-hub
    await taskNavigation.switchToTask("r1-owner");
    await tick();
    deleteHandler = (id) => {
      detailsById.delete(id);
      return jsonResp(
        { error: "Task not found", code: "task_not_routed" },
        404,
      );
    };
    await taskActions.exitCurrentTask();
    await tick();
    assert.equal(state.taskId, "p-hub");

    // 4. Forwarded 502 (ApiError outcome 'unknown') followed by GET 200 -> task still exists, stay on r1-owner
    detailsById.set(
      "r1-owner",
      detailResponse({
        id: "r1-owner",
        title: "R1Title",
        parentId: "p-hub",
        cwd: "/owner/only-dir",
        archived: true,
      }),
    );
    await taskNavigation.switchToTask("r1-owner");
    await tick();
    deleteHandler = () =>
      jsonResp({ error: "Bad Gateway", code: "host_unreachable" }, 502);
    await taskActions.exitCurrentTask();
    await tick();
    assert.equal(
      state.taskId,
      "r1-owner",
      "502 unknown followed by GET 200 must stay on current task",
    );

    // 5. Forwarded 502 (ApiError outcome 'unknown') followed by GET 404 -> confirmed gone, leave to p-hub
    deleteHandler = (id) => {
      detailsById.delete(id);
      return jsonResp({ error: "Bad Gateway", code: "host_unreachable" }, 502);
    };
    await taskActions.exitCurrentTask();
    await tick();
    assert.equal(
      state.taskId,
      "p-hub",
      "502 unknown followed by GET 404 must leave to logical parent p-hub",
    );
  });

  it("/switch excludes unroutable ExternalParentTaskSummary placeholders (host: null) [regression guard]", async () => {
    hubListEntries = [
      localTask("root-hub", "root", null),
      localTask("p-hub", "HubParent", "root-hub"),
      remotePlaceholder("r1-owner", "R1Title", "p-hub", "owner", {
        agentId: "mock",
        cwd: "/owner/only-dir",
      }),
      { id: "ext-parent-id", host: null, parentId: null, title: null },
    ];
    await taskNavigation.switchToTask("p-hub");
    await topology.loadTaskTree();
    await tick();
    dom.input.value = "";
    commands.updateSlashMenu();
    await openMenuAndWait("/switch ", "R1Title");
    const primaries = Array.from<HTMLElement>(
      dom.slashMenu.querySelectorAll(".slash-item .slash-primary"),
    ).map((el) => el.textContent.trim());
    assert.ok(primaries.includes("R1Title"));
    assert.ok(
      !primaries.includes("ext-parent-id"),
      "/switch must not list external parent placeholders (host: null)",
    );
  });

  it("/exit unknown-outcome probe does not navigate or append error if user switched away while GET is in flight [regression guard]", async () => {
    detailsById.set(
      "r1-owner",
      detailResponse({
        id: "r1-owner",
        title: "R1Title",
        parentId: "p-hub",
        cwd: "/owner/only-dir",
        archived: true,
      }),
    );
    await taskNavigation.switchToTask("r1-owner");
    await tick();

    let resolveProbe: ((res: Response) => void) | null = null;
    let markProbeStarted: (() => void) | null = null;
    const probeStarted = new Promise<void>((resolve) => {
      markProbeStarted = resolve;
    });
    const prevFetch = globalThis.fetch;
    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (
        url === "/api/v1/tasks/r1-owner" &&
        (!init?.method || init.method === "GET") &&
        resolveProbe === null
      ) {
        return new Promise<Response>((resolve) => {
          resolveProbe = resolve;
          markProbeStarted?.();
        });
      }
      return prevFetch(input, init);
    };

    try {
      deleteHandler = () =>
        jsonResp({ error: "Task not found", code: "task_not_routed" }, 404);
      const exitPromise = taskActions.exitCurrentTask();
      await probeStarted;
      assert.ok(resolveProbe, "confirming GET must be in flight");

      // User switches to hub-sib before the confirming GET settles with 404.
      await taskNavigation.switchToTask("hub-sib");
      await tick();
      assert.equal(state.taskId, "hub-sib");

      (resolveProbe as (res: Response) => void)(
        jsonResp({ error: "Task not found", code: "task_not_routed" }, 404),
      );
      await exitPromise;
      await tick();
      assert.equal(
        state.taskId,
        "hub-sib",
        "stale 404 from /exit probe must not yank user away from hub-sib",
      );
    } finally {
      globalThis.fetch = prevFetch;
    }
  });
});
