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
) {
  return { id, host, parentId, title };
}

function detailResponse(input: {
  id: string;
  title: string | null;
  parentId: string | null;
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
    parentAgentId: null,
    agentId: "mock",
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

  let hubListEntries: unknown[];
  let archivedListEntries: unknown[];
  let detailsById: Map<string, ReturnType<typeof detailResponse>>;
  let detailReadCounts: Map<string, number>;
  let fileInfoProbes: string[];
  let createPosts: Array<Record<string, unknown>>;
  let switchedTo: string[];

  before(async () => {
    setupDOM();
    const stateMod = await import("../public/js/state.ts");
    state = stateMod.state;
    dom = stateMod.dom;
    await import("../public/js/render.ts");
    commands = await import("../public/js/commands.ts");
    taskCommand = await import("../public/js/task-command.ts");
    topology = await import("../public/js/task-topology.ts");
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
          agentId: "mock",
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
        return jsonResp(archivedListEntries);
      }
      if (url === "/api/v1/tasks" && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<
          string,
          unknown
        >;
        createPosts.push(body);
        return jsonResp({ taskId: "created-1", ...body }, 201);
      }
      if (url.startsWith("/api/v1/files/info")) {
        fileInfoProbes.push(url);
        return jsonResp({ error: "Not found" }, 404);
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

  it("includes R1 remote child placeholder in hub @ candidates while keeping /switch local-only", async () => {
    state.taskId = "p-hub";
    state.taskCwd = "/hub/work";
    topology.setCurrentTask("p-hub", { parentId: "root-hub", agentId: "mock" });
    topology.setViewedTaskArchived("p-hub", false);

    // @ from hub parent shows local child AND R1 remote child placeholder
    await openMenuAndWait("@", "R1Title");
    const rows = menuRows();
    assert.ok(rows.includes(".."));
    assert.ok(rows.includes("HubSibling"));
    assert.ok(rows.includes("R1Title"));

    // Enter on @R1Title navigates to r1-owner
    await taskCommand.executeTaskCommand("@R1Title");
    assert.deepEqual(switchedTo, ["r1-owner"]);

    // /switch remains local-only (does NOT include R1Title placeholder)
    await openMenuAndWait("/switch ", "HubSibling");
    const switchRows = menuRows();
    assert.ok(switchRows.includes("HubSibling"));
    assert.ok(!switchRows.includes("R1Title"));
  });

  it("navigates remote R1 children, @.., siblings, and absolute / from hub Root despite remote archived=true", async () => {
    state.taskId = "r1-owner";
    state.taskCwd = "/owner/only-dir";
    topology.setCurrentTask("r1-owner", { parentId: "p-hub", agentId: "mock" });
    topology.setViewedTaskArchived("r1-owner", true);

    // 1) @ lists remote detail children (OwnerSub, R2Chain) and ..
    await openMenuAndWait("@", "OwnerSub");
    const rows = menuRows();
    assert.ok(rows.includes(".."));
    assert.ok(rows.includes("OwnerSub"));
    assert.ok(rows.includes("R2Chain"));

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

    // Sibling of R2 comes from R1's detail children (OwnerSub)
    await openMenuAndWait("@../", "OwnerSub");
    assert.ok(menuRows().includes("OwnerSub"));

    // @.. from R2 opens R1 on owner
    await taskCommand.executeTaskCommand("@..");
    assert.deepEqual(switchedTo, ["r1-owner"]);

    // Restore viewed task to r2-owner2 before entering ChainLeaf
    state.taskId = "r2-owner2";
    topology.setCurrentTask("r2-owner2", {
      parentId: "r1-owner",
      agentId: "mock",
    });
    topology.setViewedTaskArchived("r2-owner2", true);

    // Enter on direct child ChainLeaf opens r2-leaf
    await taskCommand.executeTaskCommand("@ChainLeaf");
    assert.deepEqual(switchedTo, ["r1-owner", "r2-leaf"]);
  });

  it("skips hub cwd probe for bare + and bare /new on a remote task with an owner-only cwd, while + <path> still probes", async () => {
    state.taskId = "r1-owner";
    state.taskCwd = "/owner/only-dir";
    topology.setCurrentTask("r1-owner", { parentId: "p-hub", agentId: "mock" });
    topology.setViewedTaskArchived("r1-owner", true);

    // Bare +title does NOT probe /api/v1/files/info on hub and posts parentId = r1-owner
    await taskCommand.executeTaskCommand("+subtask");
    assert.equal(fileInfoProbes.length, 0, "bare + skips hub cwd probe");
    assert.equal(createPosts.length, 1);
    assert.deepEqual(createPosts[0], {
      parentId: "r1-owner",
      cwd: "/owner/only-dir",
      title: "subtask",
    });

    // Bare /new also skips hub cwd probe
    await commands.handleSlashCommand("/new");
    assert.equal(fileInfoProbes.length, 0, "bare /new skips hub cwd probe");
    assert.equal(createPosts.length, 2);
    assert.equal(createPosts[1].parentId, "r1-owner");
    assert.equal(createPosts[1].cwd, "/owner/only-dir");

    // Restore viewed task to r1-owner (since /new resets UI for new task)
    state.taskId = "r1-owner";
    state.taskCwd = "/owner/only-dir";

    // + <path> STILL probes cwd on hub as before
    await taskCommand.executeTaskCommand("+withpath /missing-on-hub");
    assert.equal(fileInfoProbes.length, 1, "+ <path> still probes cwd");
    assert.equal(createPosts.length, 2, "failed cwd probe blocks create");
  });
});
