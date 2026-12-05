import { describe, it, before, after, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import { setupDOM, teardownDOM, resetState } from "./frontend-setup.ts";

describe("state", () => {
  let mod: any;

  before(async () => {
    setupDOM();
    mod = await import("../public/js/state.ts");
    // Loading input-actions registers the action refresher used by setBusy /
    // updateModeUI to repaint the send/attach buttons. Without this, those
    // calls don't touch the DOM and assertions on button text fail.
    await import("../public/js/input-actions.ts");
  });
  after(() => {
    teardownDOM();
  });
  beforeEach(() => {
    resetState(mod.state, mod.dom);
  });

  describe("DOM refs", () => {
    it("resolves all DOM elements", () => {
      assert.ok(mod.dom.messages);
      assert.ok(mod.dom.input);
      assert.ok(mod.dom.sendBtn);
      assert.ok(mod.dom.prompt);
      assert.ok(mod.dom.status);
      assert.ok(mod.dom.taskInfo);
      assert.ok(mod.dom.inboxBtn);
      assert.ok(mod.dom.inboxCount);
      assert.ok(mod.dom.themeBtn);
      assert.ok(mod.dom.slashMenu);
      assert.ok(mod.dom.inputArea);
    });

    describe("inbox count", () => {
      it("hides zero and renders counts up to 9+", () => {
        mod.updateInboxCount(0);
        assert.equal(mod.dom.inboxCount.hidden, true);
        assert.equal(mod.dom.inboxCount.textContent, "");
        assert.equal(
          mod.dom.inboxBtn.getAttribute("aria-label"),
          "Inbox, no pending messages",
        );

        mod.updateInboxCount(3);
        assert.equal(mod.state.inboxCount, 3);
        assert.equal(mod.dom.inboxCount.hidden, false);
        assert.equal(mod.dom.inboxCount.textContent, "(3)");
        assert.equal(
          mod.dom.inboxBtn.getAttribute("aria-label"),
          "Inbox, 3 pending messages",
        );

        mod.updateInboxCount(12);
        assert.equal(mod.dom.inboxCount.textContent, "(9+)");
        assert.equal(
          mod.dom.inboxBtn.getAttribute("aria-label"),
          "Inbox, 12 pending messages",
        );
      });
    });
  });

  describe("config helpers", () => {
    beforeEach(() => {
      mod.state.configOptions = [
        {
          id: "model",
          name: "Model",
          currentValue: "sonnet",
          options: [
            { value: "sonnet", name: "Sonnet" },
            { value: "opus", name: "Opus" },
          ],
        },
        { id: "mode", name: "Mode", currentValue: "agent", options: [] },
      ];
    });

    it("getConfigOption finds by id", () => {
      assert.equal(mod.getConfigOption("model").name, "Model");
      assert.equal(mod.getConfigOption("unknown"), undefined);
    });

    it("getConfigValue returns currentValue", () => {
      assert.equal(mod.getConfigValue("model"), "sonnet");
      assert.equal(mod.getConfigValue("unknown"), null);
    });

    it("setConfigValue updates currentValue", () => {
      mod.setConfigValue("model", "opus");
      assert.equal(mod.getConfigValue("model"), "opus");
    });

    it("setConfigValue ignores unknown id", () => {
      mod.setConfigValue("unknown", "val");
      assert.equal(mod.getConfigValue("unknown"), null);
    });

    it("updateConfigOptions replaces all options", () => {
      const newOpts = [
        { id: "new", name: "New", currentValue: "x", options: [] },
      ];
      mod.updateConfigOptions(newOpts);
      assert.equal(mod.state.configOptions.length, 1);
      assert.equal(mod.getConfigOption("new").name, "New");
      assert.equal(mod.getConfigOption("model"), undefined);
    });
  });

  describe("updateStatusBar", () => {
    it("shows model without provider, usage, then cwd", () => {
      mod.state.configOptions = [
        {
          id: "model",
          name: "Model",
          currentValue: "github-copilot/gpt-5.6-sol",
          options: [],
        },
      ];
      mod.state.contextUsage = { used: 204_481, size: 1_050_000 };
      mod.state.taskCwd = "/Users/lelouch/mine/code/webagent/main";

      mod.updateStatusBar();

      assert.equal(
        mod.dom.statusBar.textContent,
        "gpt-5.6-sol\u00a0·\u00a0204k/1.05m\u00a0·\u00a0/Users/lelouch/mine/code/webagent/main",
      );
      assert.equal(
        mod.dom.statusBar.querySelector(".status-model")?.getAttribute("title"),
        "github-copilot/gpt-5.6-sol",
      );
      assert.equal(
        mod.dom.statusBar.querySelector(".status-usage")?.getAttribute("title"),
        "204,481 / 1,050,000 tokens",
      );
      assert.equal(mod.dom.statusBar.lastElementChild?.className, "status-cwd");
      assert.equal(
        mod.dom.statusBar.querySelector(".status-cwd-prefix")?.textContent,
        "/",
      );
    });

    it("omits usage and extra separators when unavailable", () => {
      mod.state.configOptions = [
        {
          id: "model",
          name: "Model",
          currentValue: "opencode/claude-sonnet-4-5",
          options: [],
        },
      ];
      mod.state.taskCwd = "/tmp/project";

      mod.updateStatusBar();

      assert.equal(
        mod.dom.statusBar.textContent,
        "claude-sonnet-4-5\u00a0·\u00a0/tmp/project",
      );
      assert.equal(mod.dom.statusBar.querySelector(".status-usage"), null);
    });

    it("keeps path roots outside the truncating tail", () => {
      assert.deepEqual(mod.splitDisplayPath("~/mine/code/webagent"), {
        prefix: "~/",
        tail: "mine/code/webagent",
      });
      assert.deepEqual(mod.splitDisplayPath("/Users/me/project"), {
        prefix: "/",
        tail: "Users/me/project",
      });
      assert.deepEqual(mod.splitDisplayPath("C:\\Users\\me"), {
        prefix: "C:\\",
        tail: "Users\\me",
      });
    });

    it("formats compact token values", () => {
      assert.equal(mod.formatTokenCount(842), "842");
      assert.equal(mod.formatTokenCount(8_400), "8.4k");
      assert.equal(mod.formatTokenCount(61_234), "61k");
      assert.equal(mod.formatTokenCount(1_050_000), "1.05m");
    });
  });

  describe("setBusy", () => {
    it("sets busy state and updates UI", () => {
      mod.setBusy(true);
      assert.equal(mod.state.busy, true);
      assert.equal(mod.dom.sendBtn.textContent, "^C");
      assert.ok(mod.dom.sendBtn.classList.contains("cancel"));
      assert.ok(mod.dom.prompt.classList.contains("busy"));
    });

    it("clears busy state and updates UI", () => {
      mod.setBusy(true);
      mod.setBusy(false);
      assert.equal(mod.state.busy, false);
      assert.equal(mod.dom.sendBtn.textContent, "↵");
      assert.ok(!mod.dom.sendBtn.classList.contains("cancel"));
      assert.ok(!mod.dom.prompt.classList.contains("busy"));
    });
  });

  describe("updateModeUI", () => {
    it("adds plan-mode class for plan mode", () => {
      mod.state.configOptions = [
        { id: "mode", currentValue: "mode#plan", options: [] },
      ];
      mod.updateModeUI();
      assert.ok(mod.dom.inputArea.classList.contains("plan-mode"));
      assert.ok(!mod.dom.inputArea.classList.contains("autopilot-mode"));
    });

    it("adds autopilot-mode class for autopilot mode", () => {
      mod.state.configOptions = [
        { id: "mode", currentValue: "mode#autopilot", options: [] },
      ];
      mod.updateModeUI();
      assert.ok(mod.dom.inputArea.classList.contains("autopilot-mode"));
      assert.ok(!mod.dom.inputArea.classList.contains("plan-mode"));
    });

    it("removes mode classes for agent mode", () => {
      mod.dom.inputArea.classList.add("plan-mode");
      mod.state.configOptions = [
        { id: "mode", currentValue: "agent", options: [] },
      ];
      mod.updateModeUI();
      assert.ok(!mod.dom.inputArea.classList.contains("plan-mode"));
      assert.ok(!mod.dom.inputArea.classList.contains("autopilot-mode"));
    });

    it("adds autopilot-mode class for Claude bypassPermissions", () => {
      mod.state.configOptions = [
        { id: "mode", currentValue: "bypassPermissions", options: [] },
      ];
      mod.updateModeUI();
      assert.ok(mod.dom.inputArea.classList.contains("autopilot-mode"));
    });

    it("adds plan-mode class for Claude bare 'plan'", () => {
      mod.state.configOptions = [
        { id: "mode", currentValue: "plan", options: [] },
      ];
      mod.updateModeUI();
      assert.ok(mod.dom.inputArea.classList.contains("plan-mode"));
    });

    it("hides pill for Copilot agent (canonical default)", () => {
      mod.state.configOptions = [
        {
          id: "mode",
          currentValue: "https://x.example/modes#agent",
          options: [],
        },
      ];
      mod.updateModeUI();
      assert.equal(mod.dom.modePill.textContent, "");
    });

    it("hides pill for Claude default (canonical default)", () => {
      mod.state.configOptions = [
        { id: "mode", currentValue: "default", options: [] },
      ];
      mod.updateModeUI();
      assert.equal(mod.dom.modePill.textContent, "");
    });

    it("shows camelCase-split label for bypassPermissions", () => {
      mod.state.configOptions = [
        { id: "mode", currentValue: "bypassPermissions", options: [] },
      ];
      mod.updateModeUI();
      assert.equal(mod.dom.modePill.textContent, "bypass Permissions");
    });

    it("shows label for acceptEdits (default bucket but not canonical)", () => {
      mod.state.configOptions = [
        { id: "mode", currentValue: "acceptEdits", options: [] },
      ];
      mod.updateModeUI();
      assert.equal(mod.dom.modePill.textContent, "accept Edits");
      // acceptEdits is in default bucket — neither plan-mode nor autopilot-mode
      assert.ok(!mod.dom.inputArea.classList.contains("plan-mode"));
      assert.ok(!mod.dom.inputArea.classList.contains("autopilot-mode"));
    });

    it("shows short label for Copilot URL form", () => {
      mod.state.configOptions = [
        {
          id: "mode",
          currentValue: "https://x.example/modes#autopilot",
          options: [],
        },
      ];
      mod.updateModeUI();
      assert.equal(mod.dom.modePill.textContent, "autopilot");
    });
  });

  describe("requestNewTask", () => {
    it("creates a task via REST with inherited taskId", async () => {
      const calls: Array<{ url: string; init?: RequestInit }> = [];
      globalThis.fetch = (async (url: string, init?: RequestInit) => {
        calls.push({ url, init });
        return { ok: true, text: async () => "{}", json: async () => ({}) };
      }) as any;

      mod.state.taskId = "existing-id";
      mod.state.pendingNavigationTaskId = "old-target";
      const previousGeneration = mod.state.taskSwitchGen;
      mod.requestNewTask({ parentId: "existing-id" });
      assert.equal(mod.state.awaitingNewTask, true);
      assert.equal(mod.state.pendingNavigationTaskId, null);
      assert.equal(mod.state.taskSwitchGen, previousGeneration + 1);
      await new Promise((r) => setTimeout(r, 0));

      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, "/api/v1/tasks/existing-id/create");
      assert.equal(calls[0].init!.method, "POST");
      const body = JSON.parse(calls[0].init!.body as string);
      assert.equal(body.parentId, undefined);
      assert.equal(body.host, undefined);
      assert.equal(body.inheritFromTaskId, undefined);
    });

    it("addresses cross-host create via URL /api/v1/tasks/:id/create?host= without parentId or host in body [behavior proof]", async () => {
      const calls: Array<{ url: string; init?: RequestInit }> = [];
      globalThis.fetch = (async (url: string, init?: RequestInit) => {
        calls.push({ url, init });
        return { ok: true, text: async () => "{}", json: async () => ({}) };
      }) as any;

      mod.requestNewTask({
        parentId: "remote-parent",
        host: "owner",
        agentId: "pi",
        cwd: "/work",
      });
      await new Promise((r) => setTimeout(r, 0));

      assert.equal(calls.length, 1);
      assert.equal(
        calls[0].url,
        "/api/v1/tasks/remote-parent/create?host=owner",
      );
      assert.equal(calls[0].init!.method, "POST");
      const body = JSON.parse(calls[0].init!.body as string);
      assert.deepEqual(body, { agentId: "pi", cwd: "/work" });
      assert.equal(Object.hasOwn(body, "parentId"), false);
      assert.equal(Object.hasOwn(body, "host"), false);
    });

    it("creates a task with custom cwd", async () => {
      const calls: Array<{ url: string; init?: RequestInit }> = [];
      globalThis.fetch = (async (url: string, init?: RequestInit) => {
        calls.push({ url, init });
        return { ok: true, text: async () => "{}", json: async () => ({}) };
      }) as any;

      mod.requestNewTask({ parentId: "existing-id", cwd: "/tmp" });
      await new Promise((r) => setTimeout(r, 0));

      const body = JSON.parse(calls[0].init?.body as string);
      assert.equal(body.cwd, "/tmp");
    });

    it("releases new-task ownership when creation fails", async () => {
      mock.timers.enable({ apis: ["setTimeout"] });
      try {
        globalThis.fetch = async () => {
          throw new Error("network");
        };

        mod.requestNewTask({ parentId: "existing-id" });
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(mod.state.awaitingNewTask, true);

        mock.timers.tick(3000);
        assert.equal(mod.state.awaitingNewTask, false);
      } finally {
        mock.timers.reset();
      }
    });

    it("releases failed create ownership even after generation changes", async () => {
      mock.timers.enable({ apis: ["setTimeout"] });
      try {
        globalThis.fetch = async () => {
          throw new Error("network");
        };

        mod.requestNewTask({ parentId: "existing-id" });
        await new Promise((resolve) => setImmediate(resolve));
        assert.ok(mod.state.pendingNewTaskOpId);
        mod.state.taskSwitchGen++;

        mock.timers.tick(3000);
        assert.equal(mod.state.pendingNewTaskOpId, null);
      } finally {
        mock.timers.reset();
      }
    });

    it("serializes rapid new-task requests", async () => {
      let createCalls = 0;
      globalThis.fetch = () =>
        new Promise<Response>(() => {
          createCalls++;
        });

      mod.requestNewTask({ parentId: "existing-id" });
      mod.requestNewTask({ parentId: "existing-id" });
      await new Promise((resolve) => setImmediate(resolve));

      assert.equal(createCalls, 1);
      assert.equal(mod.state.awaitingNewTask, true);
    });
  });

  describe("resetTaskUI", () => {
    it("clears messages and resets state", () => {
      mod.dom.messages.innerHTML = "<div>test</div>";
      mod.state.currentAssistantEl = {};
      mod.state.currentAssistantText = "text";
      mod.state.pendingAttachments.push({
        kind: "image",
        file: { name: "x.png", type: "image/png" },
        mimeType: "image/png",
        name: "x.png",
      });
      mod.state.followMessages = false;
      mod.setBusy(true);

      mod.resetTaskUI();

      assert.equal(mod.dom.messages.innerHTML, "");
      assert.equal(mod.state.currentAssistantEl, null);
      assert.equal(mod.state.currentAssistantText, "");
      assert.equal(mod.state.pendingAttachments.length, 0);
      assert.equal(mod.state.followMessages, true);
      assert.equal(mod.state.busy, false);
    });

    it("re-enables input and send button after task deletion", () => {
      mod.dom.input.disabled = true;
      mod.dom.sendBtn.disabled = true;
      mod.dom.input.placeholder = "Task deleted";

      mod.resetTaskUI();

      assert.equal(mod.dom.input.disabled, false);
      assert.equal(mod.dom.sendBtn.disabled, false);
      assert.notEqual(mod.dom.input.placeholder, "Task deleted");
    });

    it("clears task title and metadata", () => {
      mod.state.taskTitle = "Old Title";
      mod.state.taskCwd = "/old/path";
      mod.state.taskCwdDisplay = "~/old/path";
      mod.state.configOptions = [
        { id: "model", name: "Model", currentValue: "x", options: [] },
      ];
      mod.dom.taskInfo.textContent = "Old Title";
      document.title = "Old Title";

      mod.resetTaskUI();

      assert.equal(mod.state.taskTitle, null);
      assert.equal(mod.state.taskCwd, null);
      assert.equal(mod.state.taskCwdDisplay, null);
      assert.deepEqual(mod.state.configOptions, []);
      assert.equal(mod.dom.taskInfo.textContent, "");
      assert.equal(document.title, ">_");
    });
  });

  describe("sendCancel", () => {
    it("sends cancel via REST when busy", async () => {
      const calls: Array<{ url: string; init?: RequestInit }> = [];
      globalThis.fetch = (async (url: string, init?: RequestInit) => {
        calls.push({ url, init });
        return {
          ok: true,
          text: async () => JSON.stringify({ ok: true, status: "cancelling" }),
        };
      }) as any;

      mod.state.busy = true;
      mod.state.taskId = "s1";
      mod.state.currentBashEl = null;

      assert.equal((await mod.sendCancel())?.status, "cancelling");

      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, "/api/v1/tasks/s1/cancel");
      assert.equal(calls[0].init?.method, "POST");
    });

    it("sends cancel when busy with bash", async () => {
      const calls: Array<{ url: string; init?: RequestInit }> = [];
      globalThis.fetch = (async (url: string, init?: RequestInit) => {
        calls.push({ url, init });
        return {
          ok: true,
          text: async () => JSON.stringify({ ok: true, status: "cancelling" }),
        };
      }) as any;

      mod.state.busy = true;
      mod.state.taskId = "s1";
      mod.state.currentBashEl = {};

      assert.equal((await mod.sendCancel())?.status, "cancelling");

      assert.equal(calls[0].url, "/api/v1/tasks/s1/cancel");
    });

    it("returns false when not busy", async () => {
      mod.state.taskId = "s1";
      mod.state.busy = false;
      assert.equal(await mod.sendCancel(), null);
    });

    it("force-sends cancel when frontend state is incorrectly idle", async () => {
      const calls: Array<{ url: string; init?: RequestInit }> = [];
      globalThis.fetch = (async (url: string, init?: RequestInit) => {
        calls.push({ url, init });
        return {
          ok: true,
          text: async () => JSON.stringify({ ok: true, status: "cancelling" }),
        };
      }) as any;
      mod.state.taskId = "s1";
      mod.state.busy = false;

      assert.equal(
        (await mod.sendCancel({ force: true }))?.status,
        "cancelling",
      );
      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, "/api/v1/tasks/s1/cancel");
      assert.equal(calls[0].init?.method, "POST");
    });

    it("surfaces cancel request failures", async () => {
      globalThis.fetch = (async () => ({
        ok: false,
        json: async () => ({ error: "Agent not ready" }),
      })) as any;
      mod.state.busy = true;
      mod.state.taskId = "s1";

      await assert.rejects(mod.sendCancel(), /Agent not ready/);
    });

    it("does not apply a stale terminal result after a newer state patch", async () => {
      let resolveCancel!: (value: Response) => void;
      globalThis.fetch = () =>
        new Promise<Response>((resolve) => {
          resolveCancel = resolve;
        });
      mod.state.busy = true;
      mod.state.taskId = "s1";
      mod.state.lastStateSeq = 3;

      const pending = mod.sendCancel();
      mod.applyStatePatch({
        seq: 4,
        patch: {
          runtime: {
            busy: {
              kind: "agent",
              since: "new",
              promptId: "new-prompt",
            },
          },
        },
      });
      resolveCancel({
        ok: true,
        text: async () => JSON.stringify({ ok: true, status: "idle" }),
      } as Response);
      await pending;

      assert.equal(mod.state.busy, true);
      assert.equal(mod.state.lastStateSeq, 4);
    });

    it("clears optimistic status when cancel was superseded", async () => {
      globalThis.fetch = (async () => ({
        ok: true,
        text: async () => JSON.stringify({ ok: true, status: "superseded" }),
      })) as any;
      mod.state.busy = true;
      mod.state.taskId = "s1";

      assert.equal((await mod.sendCancel())?.status, "superseded");
      assert.equal(mod.state.busy, true);
      assert.equal(mod.state.cancelStatus, null);
    });
  });

  describe("hash routing", () => {
    it("getHashTaskId returns null for empty hash", () => {
      globalThis.location.hash = "";
      assert.equal(mod.getHashTaskId(), null);
    });

    it("getHashTaskId returns id from hash", () => {
      globalThis.location.hash = "#abc123";
      assert.equal(mod.getHashTaskId(), "abc123");
    });

    it("addresses Root by its own hash, like every task", () => {
      const rootId = "6f1c2e9a-0d4b-4c8e-9a51-3b7f2d8e4c10";
      history.replaceState(null, "", "/?view=chat#old-task");

      // A reload must return to Root, so Root keeps a stable deep link too.
      mod.setHashTaskId(rootId);
      assert.equal(location.pathname, "/");
      assert.equal(location.search, "?view=chat");
      assert.equal(location.hash, `#${rootId}`);

      mod.setHashTaskId("root-forged");
      assert.equal(location.hash, "#root-forged");
      mod.setHashTaskId("child-task");
      assert.equal(location.hash, "#child-task");
    });

    it("setHashTaskId keeps a hash for child tasks", () => {
      mod.setHashTaskId("child-task");

      assert.equal(location.hash, "#child-task");
    });

    it("updateTaskInfo sets text and title", () => {
      mod.updateTaskInfo("abc12345-full-id", "My Task");
      assert.equal(mod.dom.taskInfo.textContent, "My Task");
      assert.equal(globalThis.document.title, "My Task");
    });

    it("updateTaskInfo truncates id when no title", () => {
      mod.updateTaskInfo("abc12345-full-id", null);
      assert.equal(mod.dom.taskInfo.textContent, "abc12345…");
      assert.equal(globalThis.document.title, ">_");
    });
  });

  describe("snapshot / state_patch", () => {
    function snap(
      seq: number,
      busy: any,
      taskExtras: Record<string, any> = {},
    ): any {
      return {
        version: 1,
        seq,
        task: {
          id: "s",
          title: null,
          cwd: "/",
          model: null,
          mode: null,
          createdAt: null,
          lastEventSeq: 0,
          ...taskExtras,
        },
        runtime: { busy },
      };
    }

    it("applySnapshot sets busy and resets lastStateSeq", () => {
      mod.state.lastStateSeq = 42;
      mod.setBusy(false);
      mod.applySnapshot(snap(7, { kind: "agent", since: "", promptId: null }));
      assert.equal(mod.state.lastStateSeq, 7);
      assert.equal(mod.state.busy, true);
    });

    it("applySnapshot exposes cancel status", () => {
      mod.applySnapshot(
        snap(7, {
          kind: "agent",
          since: "",
          promptId: null,
          cancelStatus: "unconfirmed",
        }),
      );
      assert.equal(mod.state.cancelStatus, "unconfirmed");
      assert.equal(mod.state.busy, true);
    });

    it("applySnapshot with null busy clears busy", () => {
      mod.setBusy(true);
      mod.applySnapshot(snap(3, null));
      assert.equal(mod.state.busy, false);
      assert.equal(mod.state.lastStateSeq, 3);
    });

    it("applySnapshot installs the current runtime plan", () => {
      const plan = [{ status: "in_progress", content: "Snapshot work" }];
      const snapshot = snap(4, null);
      snapshot.runtime.plan = plan;

      mod.applySnapshot(snapshot);

      assert.deepEqual(mod.state.plan, plan);
    });

    it("applySnapshot installs display cwd", () => {
      mod.applySnapshot(snap(4, null, { cwdDisplay: "~/project" }));

      assert.equal(mod.state.taskCwdDisplay, "~/project");
    });

    it("applySnapshot installs context usage", () => {
      const snapshot = snap(4, null);
      snapshot.runtime.contextUsage = { used: 61_234, size: 272_000 };

      mod.applySnapshot(snapshot);

      assert.deepEqual(mod.state.contextUsage, {
        used: 61_234,
        size: 272_000,
      });
    });

    it("applyStatePatch applies in-order patch and bumps seq", () => {
      mod.state.lastStateSeq = 5;
      const ok = mod.applyStatePatch({
        seq: 6,
        patch: {
          runtime: { busy: { kind: "agent", since: "", promptId: null } },
        },
      });
      assert.equal(ok, true);
      assert.equal(mod.state.lastStateSeq, 6);
      assert.equal(mod.state.busy, true);
    });

    it("applyStatePatch exposes requested cancel status", () => {
      mod.state.lastStateSeq = 5;
      const ok = mod.applyStatePatch({
        seq: 6,
        patch: {
          runtime: {
            busy: {
              kind: "agent",
              since: "",
              promptId: null,
              cancelStatus: "requested",
            },
          },
        },
      });
      assert.equal(ok, true);
      assert.equal(mod.state.cancelStatus, "requested");
      assert.equal(mod.state.busy, true);
    });

    it("applyStatePatch returns false on seq gap and does not mutate", () => {
      mod.state.lastStateSeq = 5;
      mod.setBusy(false);
      const ok = mod.applyStatePatch({
        seq: 8,
        patch: {
          runtime: { busy: { kind: "agent", since: "", promptId: null } },
        },
      });
      assert.equal(ok, false);
      assert.equal(mod.state.lastStateSeq, 5);
      assert.equal(mod.state.busy, false);
    });

    it("applyStatePatch with null busy clears busy", () => {
      mod.state.lastStateSeq = 2;
      mod.setBusy(true);
      const ok = mod.applyStatePatch({
        seq: 3,
        patch: { runtime: { busy: null } },
      });
      assert.equal(ok, true);
      assert.equal(mod.state.busy, false);
    });

    it("applyStatePatch replaces and clears the runtime plan", () => {
      mod.state.lastStateSeq = 0;
      const plan = [{ status: "pending", content: "Patch work" }];

      assert.equal(
        mod.applyStatePatch({
          seq: 1,
          patch: { runtime: { plan } },
        }),
        true,
      );
      assert.deepEqual(mod.state.plan, plan);

      assert.equal(
        mod.applyStatePatch({
          seq: 2,
          patch: { runtime: { plan: null } },
        }),
        true,
      );
      assert.equal(mod.state.plan, null);
    });

    it("applyStatePatch updates and clears context usage", () => {
      mod.state.lastStateSeq = 0;

      assert.equal(
        mod.applyStatePatch({
          seq: 1,
          patch: {
            runtime: {
              contextUsage: { used: 61_234, size: 272_000 },
            },
          },
        }),
        true,
      );
      assert.deepEqual(mod.state.contextUsage, {
        used: 61_234,
        size: 272_000,
      });

      assert.equal(
        mod.applyStatePatch({
          seq: 2,
          patch: { runtime: { contextUsage: null } },
        }),
        true,
      );
      assert.equal(mod.state.contextUsage, null);
    });

    it("reloadSnapshot applies fetched snapshot", async () => {
      const body = JSON.stringify(
        snap(11, { kind: "bash", since: "", promptId: null }),
      );
      globalThis.fetch = (async (url: string) => {
        assert.ok(url.endsWith("/snapshot"));
        return {
          ok: true,
          status: 200,
          text: async () => body,
          json: async () => JSON.parse(body),
        };
      }) as any;
      const result = await mod.reloadSnapshot("s1");
      assert.ok(result);
      assert.equal(mod.state.lastStateSeq, 11);
      assert.equal(mod.state.busy, true);
    });

    it("reloadSnapshot returns null on failure", async () => {
      globalThis.fetch = async () => {
        throw new Error("net");
      };
      const result = await mod.reloadSnapshot("s1");
      assert.equal(result, null);
    });

    // Regression: A→B rapid switch. Slow A resolves after fast B; without a
    // guard A's snapshot would clobber B's applied state. The guard is a
    // taskSwitchGen capture at reloadSnapshot entry, re-checked before
    // applySnapshot runs.
    it("reloadSnapshot drops stale result if taskSwitchGen bumped during fetch", async () => {
      mod.state.lastStateSeq = 100;
      mod.setBusy(false);

      let resolveA: (v: unknown) => void = () => {};
      const aPending = new Promise((res) => {
        resolveA = res;
      });
      const snapA = snap(5, { kind: "agent", since: "", promptId: null });
      globalThis.fetch = (async () => {
        await aPending;
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify(snapA),
        };
      }) as any;

      const pA = mod.reloadSnapshot("A");

      // Simulate another switch starting mid-fetch
      mod.state.taskSwitchGen++;

      // Now unblock A. It should NOT apply because the gen moved on.
      resolveA({});
      const res = await pA;

      assert.equal(res, null, "stale snapshot should be discarded");
      assert.equal(
        mod.state.lastStateSeq,
        100,
        "lastStateSeq must not be clobbered",
      );
      assert.equal(
        mod.state.busy,
        false,
        "busy must not flip from stale snapshot",
      );
    });

    it("reloadSnapshot drops its response when a newer patch lands in flight", async () => {
      mod.state.lastStateSeq = 5;
      mod.state.plan = null;
      let resolveSnapshot: (value: unknown) => void = () => {};
      const pendingSnapshot = new Promise((resolve) => {
        resolveSnapshot = resolve;
      });
      globalThis.fetch = (async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify(await pendingSnapshot),
      })) as any;

      const reload = mod.reloadSnapshot("s1");
      assert.equal(
        mod.applyStatePatch({
          seq: 6,
          patch: {
            runtime: {
              plan: [{ status: "in_progress", content: "New patch" }],
            },
          },
        }),
        true,
      );
      resolveSnapshot(
        snap(5, null, {
          lastEventSeq: 5,
        }),
      );

      assert.equal(await reload, null);
      assert.equal(mod.state.lastStateSeq, 6);
      assert.deepEqual(mod.state.plan, [
        { status: "in_progress", content: "New patch" },
      ]);
    });

    it("reloadSnapshot still applies when no switch happened during fetch", async () => {
      mod.state.lastStateSeq = 0;
      mod.setBusy(false);
      const startGen = mod.state.taskSwitchGen;

      const body = JSON.stringify(
        snap(9, { kind: "agent", since: "", promptId: null }),
      );
      globalThis.fetch = (async () => ({
        ok: true,
        status: 200,
        text: async () => body,
      })) as any;

      const result = await mod.reloadSnapshot("A");
      assert.ok(result);
      assert.equal(mod.state.taskSwitchGen, startGen);
      assert.equal(mod.state.lastStateSeq, 9);
      assert.equal(mod.state.busy, true);
    });

    it("hydrateTaskRuntime treats a newer state patch as authoritative", async () => {
      mod.state.lastStateSeq = 5;
      let resolveSnapshot!: (value: unknown) => void;
      const pendingSnapshot = new Promise((resolve) => {
        resolveSnapshot = resolve;
      });
      globalThis.fetch = (async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify(await pendingSnapshot),
      })) as any;

      const hydration = mod.hydrateTaskRuntime("s1");
      assert.equal(
        mod.applyStatePatch({
          seq: 6,
          patch: {
            runtime: {
              busy: { kind: "agent", since: "new", promptId: "p2" },
            },
          },
        }),
        true,
      );
      resolveSnapshot(
        snap(5, null, {
          lastEventSeq: 5,
        }),
      );

      assert.equal(await hydration, true);
      assert.equal(mod.state.lastStateSeq, 6);
      assert.equal(mod.state.busy, true);
    });

    it("hydrateTaskRuntime applies a full baseline before buffered patches", async () => {
      const oldPlan = [{ status: "in_progress", content: "Old plan" }];
      mod.state.plan = oldPlan;
      mod.state.lastStateSeq = 0;
      let resolveSnapshot!: (value: unknown) => void;
      const pendingSnapshot = new Promise((resolve) => {
        resolveSnapshot = resolve;
      });
      globalThis.fetch = (async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify(await pendingSnapshot),
      })) as any;

      const hydration = mod.hydrateTaskRuntime("s1");
      mod.state.pendingNavigationEvents.push({
        type: "state_patch",
        taskId: "s1",
        seq: 1,
        patch: {
          runtime: {
            busy: { kind: "agent", since: "new", promptId: "p2" },
          },
        },
      });
      resolveSnapshot(snap(0, null));

      assert.equal(await hydration, true);
      assert.equal(mod.state.plan, null);
      assert.equal(mod.state.busy, true);
      assert.equal(mod.state.lastStateSeq, 1);
    });

    it("overlapping hydrations keep the newest patch-buffer owner", async () => {
      const snapshots = new Map<string, (value: unknown) => void>();
      globalThis.fetch = (async (url: string) => ({
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify(
            await new Promise((resolve) => {
              snapshots.set(url, resolve);
            }),
          ),
      })) as any;
      const generation = mod.state.taskSwitchGen;

      const first = mod.hydrateTaskRuntime(
        "A",
        () => generation === mod.state.taskSwitchGen,
      );
      const second = mod.hydrateTaskRuntime("B");
      for (
        let i = 0;
        i < 10 &&
        (!snapshots.has("/api/v1/tasks/A/snapshot") ||
          !snapshots.has("/api/v1/tasks/B/snapshot"));
        i++
      ) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      const resolveA = snapshots.get("/api/v1/tasks/A/snapshot");
      const resolveB = snapshots.get("/api/v1/tasks/B/snapshot");
      assert.ok(resolveA);
      assert.ok(resolveB);
      mod.state.taskSwitchGen++;
      resolveA(snap(0, null));
      assert.equal(await first, false);
      assert.equal(mod.state.runtimeHydrationTaskId, "B");

      mod.state.taskSwitchGen = generation;
      resolveB(snap(0, null));
      assert.equal(await second, true);
      assert.equal(mod.state.runtimeHydrationTaskId, null);
    });

    it("newest same-task hydration applies patches buffered after supertask", async () => {
      const snapshots: Array<(value: unknown) => void> = [];
      globalThis.fetch = (async () => ({
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify(
            await new Promise((resolve) => {
              snapshots.push(resolve);
            }),
          ),
      })) as any;

      const older = mod.hydrateTaskRuntime("A");
      const newer = mod.hydrateTaskRuntime("A");
      for (let i = 0; i < 10 && snapshots.length < 2; i++) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      assert.equal(snapshots.length, 2);

      snapshots[0](snap(1, null));
      assert.equal(await older, true);
      mod.state.pendingNavigationEvents.push({
        type: "state_patch",
        taskId: "A",
        seq: 2,
        patch: {
          runtime: {
            busy: { kind: "agent", since: "new", promptId: "p1" },
          },
        },
      });
      snapshots[1](snap(0, null));

      assert.equal(await newer, true);
      assert.equal(mod.state.lastStateSeq, 2);
      assert.equal(mod.state.busy, true);
      assert.equal(mod.state.pendingNavigationEvents.length, 0);
    });

    it("applySnapshot populates display fallback when configOptions empty", () => {
      mod.state.configOptions = [];
      mod.applySnapshot(snap(1, null, { mode: "#plan", model: "gpt-5.4" }));
      assert.equal(mod.getFallback("mode"), "#plan");
      assert.equal(mod.getFallback("model"), "gpt-5.4");
      assert.ok(mod.dom.inputArea.classList.contains("plan-mode"));
    });

    it("applySnapshot does NOT overwrite fallback when configOptions populated", () => {
      mod.state.configOptions = [
        {
          id: "mode",
          name: "Mode",
          currentValue: "#autopilot",
          options: [{ value: "#autopilot", name: "auto" }],
        },
      ];
      mod.applySnapshot(snap(1, null, { mode: "#plan", model: "gpt-5.4" }));
      assert.equal(
        mod.getFallback("mode"),
        null,
        "fallback must remain unset when configOptions wins",
      );
    });

    it("updateConfigOptions clears fallback when populated non-empty", () => {
      mod.setFallbackFromSnapshot({
        task: { mode: "#plan", model: "gpt-5.4" },
      });
      assert.equal(mod.getFallback("mode"), "#plan");
      mod.updateConfigOptions([
        {
          id: "mode",
          name: "Mode",
          currentValue: "#autopilot",
          options: [{ value: "#autopilot", name: "auto" }],
        },
      ]);
      assert.equal(mod.getFallback("mode"), null);
    });
  });
});
