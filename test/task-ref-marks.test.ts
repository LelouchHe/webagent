import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { setupDOM, teardownDOM, resetState } from "./frontend-setup.ts";
import { buildCollaborationSystemMessage } from "../src/collaboration-message.ts";

/**
 * A row that names another task keeps naming it after it is renamed, deleted,
 * or detached. The mark is derived, never stored, from one relation set: the
 * viewed task itself, its parent, and its direct children, read from the task
 * detail (routed to the task's owner). Active or archived plays no part.
 *
 * A reference has four states — live, renamed, exited, unknown — and the
 * forbidden outcome is calling a related task exited, so every unknown state
 * (relations not read, failed read, superseded read, missing raw label,
 * unplaceable reference) must leave the reference alone.
 */

interface WorldTask {
  title: string | null;
  parentId?: string | null;
  /** Child ids; a `{ id, host }` entry is a remote child. */
  children?: Array<string | { id: string; host: string }>;
}

describe("task-reference marks", () => {
  let state: any;
  let dom: any;
  let render: typeof import("../public/js/render.ts");
  let marks: typeof import("../public/js/task-ref-marks.ts");
  let relations: typeof import("../public/js/task-relations.ts");
  let events: typeof import("../public/js/events.ts");

  /** What each task's owner answers for `GET /api/v1/tasks/:id`. */
  let world: Record<string, WorldTask> = {};
  let failReads = false;
  /** Held detail reads, released by the test in any order. */
  let hold: Array<() => void> | null = null;
  let detailReads = 0;
  const previousFetch = globalThis.fetch;

  function detailOf(id: string, task: WorldTask): unknown {
    return {
      id,
      title: task.title,
      source: "user",
      model: null,
      mode: null,
      parentId: task.parentId ?? null,
      archived: false,
      configOptions: [],
      children: (task.children ?? []).map((child) =>
        typeof child === "string"
          ? {
              id: child,
              title: child in world ? world[child].title : null,
              workflowStatus: "idle",
            }
          : {
              id: child.id,
              title: child.id in world ? world[child.id].title : null,
              host: child.host,
            },
      ),
    };
  }

  before(async () => {
    setupDOM();
    const stateMod = await import("../public/js/state.ts");
    state = stateMod.state;
    dom = stateMod.dom;
    render = await import("../public/js/render.ts");
    marks = await import("../public/js/task-ref-marks.ts");
    relations = await import("../public/js/task-relations.ts");
    events = await import("../public/js/events.ts");
  });

  after(() => {
    globalThis.fetch = previousFetch;
    teardownDOM();
  });

  beforeEach(() => {
    resetState(state, dom);
    relations.setRelationsView(null);
    relations.resetTaskRelations();
    world = {};
    failReads = false;
    hold = null;
    detailReads = 0;
    globalThis.fetch = async (input: RequestInfo | URL) => {
      const url = (
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url
      ).split("?")[0];
      const match = /^\/api\/v1\/tasks\/([^/]+)$/.exec(url);
      if (!match) return new Response("[]", { status: 200 });
      const id = decodeURIComponent(match[1]);
      detailReads += 1;
      // Snapshot the answer at request time, like a server would.
      const task = id in world ? world[id] : undefined;
      const answer =
        failReads || task === undefined
          ? new Response(JSON.stringify({ error: "nope" }), {
              status: failReads ? 500 : 404,
            })
          : new Response(JSON.stringify(detailOf(id, task)), { status: 200 });
      if (hold) {
        const queue = hold;
        await new Promise<void>((resolve) => queue.push(resolve));
      }
      return answer;
    };
  });

  afterEach(() => {
    globalThis.fetch = previousFetch;
  });

  function tick(): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, 0));
  }

  async function settle(): Promise<void> {
    for (let i = 0; i < 10; i++) await tick();
  }

  /** View `taskId` and wait for its relations to be read. */
  async function viewTask(taskId: string): Promise<void> {
    relations.setRelationsView(null);
    relations.setRelationsView(taskId);
    await settle();
  }

  async function reread(): Promise<void> {
    relations.invalidateTaskRelations();
    await settle();
  }

  function renderCreatedRow(taskId: string, taskTitle = "child"): HTMLElement {
    return render.addSystemMessage({
      title: `Created task @${taskTitle}`,
      body: `Task ID    ${taskId}`,
      taskRef: { kind: "task_created", taskId, taskTitle },
    });
  }

  /** Every reference span in the row, in title order. */
  function refSpans(row: HTMLElement): HTMLElement[] {
    return [...row.querySelectorAll<HTMLElement>(".task-ref")];
  }

  /** The one reference span in a row that carries exactly one. */
  function refSpan(row: HTMLElement): HTMLElement {
    const spans = refSpans(row);
    assert.equal(spans.length, 1, "expected exactly one reference span");
    return spans[0];
  }

  interface RefView {
    state: string | null;
    name: string | null;
    current: string | null;
    sr: string | null;
  }

  function textOf(parent: HTMLElement, selector: string): string | null {
    const found = parent.querySelector(selector);
    return found ? found.textContent : null;
  }

  function view(ref: HTMLElement): RefView {
    return {
      state: ref.getAttribute("data-ref-state"),
      name: textOf(ref, ".task-ref-name"),
      current: textOf(ref, ".task-ref-current"),
      sr: textOf(ref, ".visually-hidden"),
    };
  }

  /** The row's visible text, with the screen-reader-only notes removed. */
  function visibleText(el: HTMLElement): string {
    const clone = el.cloneNode(true) as HTMLElement;
    for (const hidden of clone.querySelectorAll(".visually-hidden")) {
      hidden.remove();
    }
    return clone.textContent;
  }

  function summaryOf(row: HTMLElement): HTMLElement {
    const summary = row.querySelector("summary");
    assert.ok(summary, "expected a summary element");
    return summary;
  }

  function assertLive(ref: HTMLElement, name: string): void {
    assert.deepEqual(view(ref), {
      state: null,
      name,
      current: null,
      sr: null,
    });
  }

  describe("the four reference states", () => {
    it("claims nothing before relations are read, or when the read fails", async () => {
      const row = renderCreatedRow("child");
      assertLive(refSpan(row), "@child");

      failReads = true;
      await viewTask("parent");
      assertLive(refSpan(row), "@child");
    });

    it("leaves a reference to a direct child completely unmarked", async () => {
      world = {
        parent: { title: "parent", children: ["child"] },
        child: { title: "child", parentId: "parent" },
      };
      await viewTask("parent");
      assertLive(refSpan(renderCreatedRow("child")), "@child");
    });

    it("strikes the recorded name and appends the current one after a rename", async () => {
      world = {
        parent: { title: "parent", children: ["child"] },
        child: { title: "child", parentId: "parent" },
      };
      await viewTask("parent");
      const row = renderCreatedRow("child");

      world.child.title = "renamed child";
      await reread();
      const ref = refSpan(row);
      assert.equal(view(ref).state, "renamed");
      // The row's own words are struck; the current name follows them.
      assert.equal(view(ref).name, "@child");
      assert.equal(view(ref).current, ' @"renamed child"');
      // The non-color carrier for assistive technology.
      assert.equal(view(ref).sr, " (renamed)");
      assert.equal(
        visibleText(summaryOf(row)),
        'Created task @child @"renamed child"',
      );
      // The row's wording is never rewritten.
      assert.match(
        row.querySelector("summary")?.innerHTML ?? "",
        /^Created task /,
      );
    });

    it("strikes only, and appends nothing, once a renamed relative leaves", async () => {
      world = {
        parent: { title: "parent", children: ["child"] },
        child: { title: "renamed child", parentId: "parent" },
      };
      await viewTask("parent");
      const row = renderCreatedRow("child");
      assert.equal(view(refSpan(row)).state, "renamed");

      // Exited wins over renamed: the current name no longer applies here.
      world.parent.children = [];
      await reread();
      assert.deepEqual(view(refSpan(row)), {
        state: "exited",
        name: "@child",
        current: null,
        sr: " (exited)",
      });
      assert.equal(visibleText(summaryOf(row)), "Created task @child");
    });

    it("returns to live when renamed back, and shows only the latest name", async () => {
      world = {
        parent: { title: "parent", children: ["child"] },
        child: { title: "v2", parentId: "parent" },
      };
      await viewTask("parent");
      const row = renderCreatedRow("child", "v1");
      const ref = refSpan(row);
      assert.equal(view(ref).current, " @v2");

      world.child.title = "v3";
      await reread();
      // No history is recorded: the row only learns the name to use now.
      assert.equal(view(ref).name, "@v1");
      assert.equal(view(ref).current, " @v3");
      assert.equal(ref.querySelectorAll(".task-ref-current").length, 1);
      assert.equal(ref.querySelectorAll(".visually-hidden").length, 1);

      world.child.title = "v1";
      await reread();
      // Every part of the mark is removed again, not left behind.
      assertLive(ref, "@v1");
      assert.equal(visibleText(summaryOf(row)), "Created task @v1");
    });

    it("makes no claim for a relative whose title is unknown", async () => {
      world = {
        parent: { title: "parent", children: ["child"] },
        child: { title: null, parentId: "parent" },
      };
      await viewTask("parent");
      assertLive(refSpan(renderCreatedRow("child")), "@child");
    });
  });

  describe("relations decide, not active or archived", () => {
    it("keeps a child live when the parent's tree is archived with it", async () => {
      // X archived with Y inside: from X, Y is still its child.
      world = {
        x: { title: "x", children: ["y"] },
        y: { title: "y", parentId: "x" },
      };
      await viewTask("x");
      const row = renderCreatedRow("y", "y");
      events.handleEvent({
        type: "system_message",
        taskId: "x",
        kind: "task_archive",
        title: "Task archived",
        body: "",
      });
      await settle();
      assertLive(refSpan(row), "@y");
    });

    it("strikes a child detached by its own archive, also after the parent is archived", async () => {
      world = {
        x: { title: "x", children: ["y"] },
        y: { title: "y", parentId: "x" },
      };
      await viewTask("x");
      const row = renderCreatedRow("y", "y");

      world.x.children = [];
      world.y.parentId = null;
      events.handleEvent({
        type: "system_message",
        taskId: "y",
        kind: "task_archive",
        title: "Task archived",
        body: "",
      });
      await settle();
      assert.equal(view(refSpan(row)).state, "exited");

      events.handleEvent({
        type: "system_message",
        taskId: "x",
        kind: "task_archive",
        title: "Task archived",
        body: "",
      });
      await settle();
      assert.equal(view(refSpan(row)).state, "exited");
    });

    it("treats cross-host edges like local ones", async () => {
      // C was created by remote B: its external parent is B. B, viewed from
      // its owner, lists C as a remote child.
      world = {
        c: { title: "c", parentId: "b" },
        b: { title: "b", children: [{ id: "c", host: "hub" }] },
      };
      await viewTask("c");
      const parentRef = render.addSystemMessage({
        title: "Cancelled by @b",
        body: "reason: stop",
        taskRef: {
          kind: "task_cancel",
          ownTaskId: "c",
          sourceTaskId: "b",
          sourceLabel: "b",
          targetTaskId: "c",
          targetLabel: "c",
        },
      });
      assertLive(refSpan(parentRef), "@b");

      await viewTask("b");
      assertLive(refSpan(renderCreatedRow("c", "c")), "@c");
    });

    it("keeps an unreadable parent related, with its title unknown", async () => {
      // An owner cannot always route to its external parent by id.
      world = { c: { title: "c", parentId: "far" } };
      await viewTask("c");
      const row = render.addSystemMessage({
        title: "Cancelled by @far",
        body: "reason: stop",
        taskRef: {
          kind: "task_cancel",
          ownTaskId: "c",
          sourceTaskId: "far",
          sourceLabel: "far",
          targetTaskId: "c",
          targetLabel: "c",
        },
      });
      assertLive(refSpan(row), "@far");
    });

    it("strikes a sibling a user messaged: it was never a relative", async () => {
      world = {
        p: { title: "p", children: ["a", "s"] },
        a: { title: "a", parentId: "p" },
        s: { title: "s", parentId: "p" },
      };
      await viewTask("a");
      const row = render.addSystemMessage({
        title: "@a sent @s",
        body: "hello",
        taskRef: {
          kind: "collaboration",
          ownTaskId: "a",
          sourceTaskId: "a",
          sourceLabel: "a",
          targetTaskId: "s",
          targetLabel: "s",
        },
      });
      const spans = refSpans(row);
      // The task's own reference is related to itself.
      assertLive(spans[0], "@a");
      assert.equal(view(spans[1]).state, "exited");
    });
  });

  describe("reading relations", () => {
    it("applies only the newest read, whatever order the answers arrive in", async () => {
      world = {
        parent: { title: "parent", children: ["child"] },
        child: { title: "child", parentId: "parent" },
      };
      await viewTask("parent");
      const row = renderCreatedRow("child");

      hold = [];
      const held = hold;
      // An older read starts while the child is still attached …
      relations.invalidateTaskRelations();
      await settle();
      // … the child is detached, and a newer read starts.
      world.parent.children = [];
      relations.invalidateTaskRelations();
      await settle();
      assert.equal(held.length, 2);
      // The newer answer lands first, then the older one.
      held[1]();
      await settle();
      held[0]();
      await settle();
      assert.equal(view(refSpan(row)).state, "exited");
    });

    it("drops the previous answer when the newest read fails", async () => {
      world = {
        parent: { title: "parent", children: ["child"] },
        child: { title: "child", parentId: "parent" },
      };
      await viewTask("parent");
      const row = renderCreatedRow("child", "old");
      assert.equal(view(refSpan(row)).state, "renamed");

      failReads = true;
      await reread();
      assertLive(refSpan(row), "@old");
    });

    it("drops a read that resolves after the connection generation changed", async () => {
      world = {
        parent: { title: "parent", children: [] },
      };
      hold = [];
      const held = hold;
      relations.setRelationsView("parent");
      await settle();
      const row = renderCreatedRow("child");
      relations.resetTaskRelations();
      held[0]();
      await settle();
      assertLive(refSpan(row), "@child");
    });

    it("keeps the viewed task across a new generation and re-reads on demand", async () => {
      world = {
        parent: { title: "parent", children: ["child"] },
        child: { title: "child", parentId: "parent" },
      };
      await viewTask("parent");
      const row = renderCreatedRow("child");
      assertLive(refSpan(row), "@child");

      // A reconnect that keeps the same task never activates it again: the
      // generation reset makes the relations unknown, and the handshake's
      // re-read must still know which task to read.
      world.parent.children = [];
      relations.resetTaskRelations();
      assertLive(refSpan(row), "@child");
      await reread();
      assert.equal(view(refSpan(row)).state, "exited");
    });

    it("re-reads on live structural events, but not on the activation announcement", async () => {
      world = {
        parent: { title: "parent", children: ["child"] },
        child: { title: "child", parentId: "parent" },
      };
      const topology = await import("../public/js/task-topology.ts");
      topology.resetTaskTopologyForTest();
      // Topology already views the task, so the announcement below starts no
      // parent lookup of its own; only relation reads are counted.
      topology.setCurrentTask("parent", { parentId: null, agentId: null });
      await viewTask("parent");
      const readsBefore = detailReads;

      state.pendingNavigationTaskId = "parent";
      events.handleEvent({
        type: "task_created",
        taskId: "parent",
        title: "parent",
        configOptions: [],
      } as any);
      await settle();
      assert.equal(detailReads, readsBefore, "activation does not re-read");
      state.pendingNavigationTaskId = null;

      // A new child of the viewed task is a new relation.
      state.taskId = "parent";
      const newRow = renderCreatedRow("new-child", "new-child");
      assert.equal(view(refSpan(newRow)).state, "exited");
      world["new-child"] = { title: "new-child", parentId: "parent" };
      world.parent.children = ["child", "new-child"];
      events.handleEvent({
        type: "task_created",
        taskId: "new-child",
        parentId: "parent",
        title: "new-child",
        configOptions: [],
      } as any);
      await settle();
      assertLive(refSpan(newRow), "@new-child");

      const row = renderCreatedRow("child");
      world.child.title = "renamed child";
      events.handleEvent({
        type: "task_title_updated",
        taskId: "child",
        title: "renamed child",
      });
      await settle();
      assert.equal(view(refSpan(row)).state, "renamed");

      world.parent.children = [];
      events.handleEvent({
        type: "task_deleted",
        taskId: "child",
        agentId: null,
      });
      await settle();
      assert.equal(view(refSpan(row)).state, "exited");
    });

    it("re-reads a remote child relation from detail after a live created row", async () => {
      world = { s1: { title: "s1" } };
      await viewTask("s1");
      const row = renderCreatedRow("remote-child");
      assert.equal(view(refSpan(row)).state, "exited");

      world.s1.children = ["remote-child"];
      world["remote-child"] = { title: "child", parentId: "s1" };
      state.taskId = "s1";
      events.handleEvent({
        type: "system_message",
        taskId: "s1",
        kind: "task_created",
        targetTaskId: "remote-child",
        taskTitle: "child",
        title: "Created task @child",
      });
      await settle();
      assertLive(refSpan(row), "@child");
      assert.equal(state.taskId, "s1");
    });

    it("does not re-read or change relations for a replayed created row", async () => {
      world = { s1: { title: "s1" } };
      await viewTask("s1");
      const row = renderCreatedRow("replayed-child");
      assert.equal(view(refSpan(row)).state, "exited");
      const readsBefore = detailReads;
      events.replayEvent(
        "system_message",
        {
          kind: "task_created",
          targetTaskId: "replayed-child",
          taskTitle: "Replayed child",
          title: 'Created task @"Replayed child"',
        },
        [{ taskId: "s1" } as never],
        0,
      );
      await settle();
      assert.equal(detailReads, readsBefore);
      assert.equal(view(refSpan(row)).state, "exited");
    });
  });

  describe("which references a row names", () => {
    /**
     * One collaboration row, projected exactly as replay builds it: the row's
     * own id plus both ids and both raw labels.
     */
    function renderCollaborationRow(input: {
      title: string;
      ownTaskId: string;
      sourceLabel?: string | null;
      targetLabel?: string | null;
    }): HTMLElement {
      return render.addSystemMessage({
        title: input.title,
        body: "hello",
        taskRef: {
          kind: "collaboration",
          ownTaskId: input.ownTaskId,
          sourceTaskId: "a",
          sourceLabel:
            input.sourceLabel === undefined ? "a" : input.sourceLabel,
          targetTaskId: "b",
          targetLabel:
            input.targetLabel === undefined ? "b" : input.targetLabel,
        },
      });
    }

    it("judges every reference of a collaboration row on its own id", async () => {
      world = {
        a: { title: "a", children: ["b"] },
        b: { title: "b", parentId: "a" },
      };
      await viewTask("a");
      const row = renderCollaborationRow({
        title: "@a sent @b",
        ownTaskId: "a",
      });
      const spans = refSpans(row);
      assert.deepEqual(
        spans.map((span) => span.textContent),
        ["@a", "@b"],
      );
      for (const span of spans) assert.equal(view(span).state, null);
      assert.equal(
        row.querySelector("summary")?.textContent,
        "@a sent @b",
        "the row's wording is unchanged",
      );

      // The target leaves: only its own reference is marked.
      world.a.children = [];
      await reread();
      assertLive(spans[0], "@a");
      assert.equal(view(spans[1]).state, "exited");

      // The source (this task itself) is renamed: only its reference is marked.
      world.a.title = "a2";
      await reread();
      assert.equal(view(spans[0]).state, "renamed");
      assert.equal(view(spans[0]).current, " @a2");
      assert.equal(view(spans[1]).state, "exited");
    });

    it("marks the source reference on the target-side projection", async () => {
      world = {
        a: { title: "a", children: ["b"] },
        b: { title: "b", parentId: "a" },
      };
      await viewTask("b");
      const row = renderCollaborationRow({
        title: "@a sent @b",
        ownTaskId: "b",
      });
      const spans = refSpans(row);
      assert.equal(spans[0].textContent, "@a");
      assert.equal(spans[1].textContent, "@b");

      world.b.parentId = null;
      await reread();
      assert.equal(view(spans[0]).state, "exited");
      assertLive(spans[1], "@b");
    });

    it("marks the other task on both sides of a cancellation row", async () => {
      world = {
        a: { title: "a", children: ["b"] },
        b: { title: "b", parentId: "a" },
      };
      await viewTask("a");
      const sourceSide = render.addSystemMessage({
        title: "@a cancelled @b",
        body: "reason: stop",
        taskRef: {
          kind: "task_cancel",
          ownTaskId: "a",
          sourceTaskId: "a",
          sourceLabel: "a",
          targetTaskId: "b",
          targetLabel: "b",
        },
      });
      const sourceSpans = refSpans(sourceSide);
      assert.deepEqual(
        sourceSpans.map((span) => span.textContent),
        ["@a", "@b"],
      );
      world.a.children = [];
      await reread();
      assertLive(sourceSpans[0], "@a");
      assert.equal(view(sourceSpans[1]).state, "exited");

      dom.messages.replaceChildren();
      world.a.children = ["b"];
      await viewTask("b");
      const targetSide = render.addSystemMessage({
        title: "Cancelled by @a",
        body: "reason: stop",
        taskRef: {
          kind: "task_cancel",
          ownTaskId: "b",
          sourceTaskId: "a",
          sourceLabel: "a",
          targetTaskId: "b",
          targetLabel: "b",
        },
      });
      assert.equal(refSpan(targetSide).textContent, "@a");
      assertLive(refSpan(targetSide), "@a");
      world.b.parentId = null;
      await reread();
      assert.equal(view(refSpan(targetSide)).state, "exited");
    });

    it("claims nothing when the raw labels are missing", () => {
      // Rows written before the raw labels existed still name their tasks in
      // `data`, but no reference can be rebuilt: nothing is claimed, and the
      // row is not marked either.
      const legacy = render.addSystemMessage({
        title: "Cancelled by @a",
        body: "reason: stop",
        taskRef: {
          kind: "task_cancel",
          ownTaskId: "b",
          sourceTaskId: "a",
          targetTaskId: "b",
        },
      });
      assert.equal(refSpans(legacy).length, 0);
      assert.equal(
        legacy.querySelector("summary")?.textContent,
        "Cancelled by @a",
      );
      assert.equal(legacy.hasAttribute("data-exited"), false);

      const created = render.addSystemMessage({
        title: "Created task @child",
        taskRef: { kind: "task_created", ownTaskId: "a", taskId: "child" },
      });
      assert.equal(refSpans(created).length, 0);
      assert.equal(created.textContent, "Created task @child");
    });

    it("marks the live collaboration envelope from its raw labels", async () => {
      // A second client watching the source task: row and delete both arrive live.
      state.taskId = "a";
      world = {
        a: { title: "a", children: ["b"] },
        b: { title: "b", parentId: "a" },
      };
      await viewTask("a");
      events.handleEvent({
        type: "system_message",
        taskId: "a",
        ...buildCollaborationSystemMessage({
          messageId: "m1",
          sourceTaskId: "a",
          sourceLabel: "a",
          targetTaskId: "b",
          targetLabel: "b",
          role: "source",
          body: "hello",
        }),
      });
      const row = dom.messages.querySelector(
        ".system-msg",
      ) as HTMLElement | null;
      assert.ok(row);
      const spans = refSpans(row);
      assert.deepEqual(
        spans.map((span) => span.textContent),
        ["@a", "@b"],
      );

      world.a.children = [];
      events.handleEvent({ type: "task_deleted", taskId: "b", agentId: null });
      await settle();
      assert.equal(view(spans[1]).state, "exited");
      assertLive(spans[0], "@a");

      // A rename of the source refreshes the same live row.
      world.a.title = "a2";
      events.handleEvent({
        type: "task_title_updated",
        taskId: "a",
        title: "a2",
      });
      await settle();
      assert.equal(view(spans[0]).state, "renamed");
      assert.equal(view(spans[0]).current, " @a2");
    });
  });

  describe("anchoring", () => {
    it("resolves or refuses a reference by task id, never by text shape", () => {
      // Adversarial titles: a reference is either placed exactly where its id
      // says it is, or not placed at all. Every accepted result must be a
      // single reference at the anchored edge — never a title-wide or
      // arbitrary match.
      const cases: Array<{
        name: string;
        title: string;
        sourceLabel: string;
        targetLabel: string;
        expectedSource: string | null;
        expectedTarget: string | null;
        sourceStart?: number;
      }> = [
        // Equal labels: the naive `indexOf` answer would be the prefix twice.
        {
          name: "identical titles",
          title: "@same sent @same",
          sourceLabel: "same",
          targetLabel: "same",
          expectedSource: "@same",
          expectedTarget: "@same",
          sourceStart: 0,
        },
        // A label that contains the separator word itself.
        {
          name: 'label containing " sent "',
          title: '@"a sent b" sent @c',
          sourceLabel: "a sent b",
          targetLabel: "c",
          expectedSource: '@"a sent b"',
          expectedTarget: "@c",
        },
        // Quotes, a backslash, a newline, a tab, and a full-width space.
        {
          name: "quoted labels",
          title: '@"he said \\"hi\\"" sent @"x\ty"',
          sourceLabel: 'he said "hi"',
          targetLabel: "x\ty",
          expectedSource: '@"he said \\"hi\\""',
          expectedTarget: '@"x\ty"',
        },
        {
          name: "newline and full-width space",
          title: '@"a\n\u3000b" sent @c',
          sourceLabel: "a\n\u3000b",
          targetLabel: "c",
          expectedSource: '@"a\n\u3000b"',
          expectedTarget: "@c",
        },
        {
          name: "label that is exactly the separator word",
          title: "@sent sent @cancelled",
          sourceLabel: "sent",
          targetLabel: "cancelled",
          expectedSource: "@sent",
          expectedTarget: "@cancelled",
        },
        {
          // A label that is not in the title cannot be proven: neither
          // reference is struck, because the two must anchor against each
          // other at the two edges.
          name: "label not present in the title",
          title: "@a sent @b",
          sourceLabel: "a",
          targetLabel: "zz",
          expectedSource: null,
          expectedTarget: null,
        },
        {
          name: "ids that do not agree with the title",
          title: "@a sent @b",
          sourceLabel: "b",
          targetLabel: "a",
          expectedSource: null,
          expectedTarget: null,
        },
      ];
      for (const testCase of cases) {
        const resolved = marks.resolveTaskRefs({
          kind: "collaboration",
          title: testCase.title,
          ownTaskId: "a",
          sourceTaskId: "a",
          sourceLabel: testCase.sourceLabel,
          targetTaskId: "b",
          targetLabel: testCase.targetLabel,
        });
        const byId = new Map(resolved.map((target) => [target.taskId, target]));
        const expectations: Array<[string, string | null, number | undefined]> =
          [
            ["a", testCase.expectedSource, testCase.sourceStart],
            ["b", testCase.expectedTarget, undefined],
          ];
        for (const [taskId, expected, start] of expectations) {
          const target = byId.get(taskId);
          assert.ok(target, `${testCase.name}: ${taskId} is still named`);
          if (expected === null) {
            assert.equal(
              target.anchor,
              null,
              `${testCase.name}: ${taskId} must not strike`,
            );
            continue;
          }
          const anchor = target.anchor;
          assert.ok(anchor, `${testCase.name}: ${taskId} must strike`);
          assert.equal(anchor.text, expected, `${testCase.name}: text`);
          assert.equal(
            testCase.title.slice(anchor.start, anchor.end),
            anchor.text,
            `${testCase.name}: the span is exactly the reference`,
          );
          assert.ok(
            anchor.end - anchor.start < testCase.title.length,
            `${testCase.name}: the span is one reference, not the whole title`,
          );
          if (start !== undefined) {
            assert.equal(anchor.start, start, `${testCase.name}: start`);
          }
        }
      }
    });

    it("proves the row reads as its kind, not just that the spans differ", () => {
      // The source sits at the front, but the title does not end with the
      // target's reference: this is not the shape a collaboration row is
      // written as, so the source's span must not be marked either. A rule
      // that only dropped *overlapping* anchors would mark it.
      const collaboration = marks.resolveTaskRefs({
        kind: "collaboration",
        title: "@a sent @b and @c",
        ownTaskId: "a",
        sourceTaskId: "a",
        sourceLabel: "a",
        targetTaskId: "b",
        targetLabel: "b",
      });
      assert.deepEqual(
        collaboration.map((target) => target.anchor),
        [null, null],
      );

      // A creation row whose reference is not at the end is equally unproven.
      const created = marks.resolveTaskRefs({
        kind: "task_created",
        title: "@child was created",
        taskId: "child",
        taskTitle: "child",
      });
      assert.equal(created[0].anchor, null);
    });

    it("narrows a persisted row's fields without inventing values", () => {
      // Replay hands over stored JSON: a non-string is "not recorded", which is
      // null per field and "" for the dispatch key. `ownTaskId` comes from the
      // stored row, not from the payload.
      assert.deepEqual(
        marks.taskRefFieldsFrom(
          {
            kind: "collaboration",
            sourceTaskId: "a",
            sourceLabel: "a",
            targetTaskId: 7,
            targetLabel: null,
            taskId: undefined,
            taskTitle: { text: "x" },
          },
          "own",
        ),
        {
          kind: "collaboration",
          ownTaskId: "own",
          taskId: null,
          taskTitle: null,
          sourceTaskId: "a",
          sourceLabel: "a",
          targetTaskId: null,
          targetLabel: null,
        },
      );
      assert.deepEqual(marks.taskRefFieldsFrom({}, null), {
        kind: "",
        ownTaskId: null,
        taskId: null,
        taskTitle: null,
        sourceTaskId: null,
        sourceLabel: null,
        targetTaskId: null,
        targetLabel: null,
      });
    });

    it("refuses two references that can only be placed on the same span", () => {
      // `@same` is both names and the whole title. The two references cannot
      // be told apart, so neither is placed; without the sibling (non-overlap)
      // condition each edge check would succeed and return the whole title
      // twice, i.e. mark a span that is not one reference.
      const resolved = marks.resolveTaskRefs({
        kind: "collaboration",
        title: "@same",
        ownTaskId: "lca",
        sourceTaskId: "a",
        sourceLabel: "same",
        targetTaskId: "b",
        targetLabel: "same",
      });
      assert.deepEqual(
        resolved.map((target) => target.anchor),
        [null, null],
      );

      // The rendered row is plain text: no reference span at all.
      const row = render.addSystemMessage({
        title: "@same",
        body: "hello",
        taskRef: {
          kind: "collaboration",
          ownTaskId: "lca",
          sourceTaskId: "a",
          sourceLabel: "same",
          targetTaskId: "b",
          targetLabel: "same",
        },
      });
      assert.equal(row.querySelectorAll(".task-ref").length, 0);
      assert.equal(row.querySelector("summary")?.textContent, "@same");
    });

    it("rejects a reference that does not sit at its anchored edge", () => {
      // The same words at the other end do not satisfy the anchor: placement is
      // decided by the ids, and the rebuilt text must land exactly there.
      const resolved = marks.resolveTaskRefs({
        kind: "task_created",
        title: "@child was created",
        taskId: "child",
        taskTitle: "child",
      });
      assert.equal(resolved.length, 1);
      assert.equal(resolved[0].taskId, "child");
      assert.equal(resolved[0].anchor, null);

      // A cancellation row whose title does not end with the other task cannot
      // be placed either, even though the reference occurs in the title.
      const cancel = marks.resolveTaskRefs({
        kind: "task_cancel",
        title: "@a sent @b",
        ownTaskId: "b",
        sourceTaskId: "a",
        sourceLabel: "a",
        targetTaskId: "b",
        targetLabel: "b",
      });
      assert.equal(cancel.length, 1);
      assert.equal(cancel[0].anchor, null);
    });

    it("leaves an unplaceable reference unmarked while the row is text", () => {
      const row = render.addSystemMessage({
        title: "@child was created",
        taskRef: { kind: "task_created", taskId: "child", taskTitle: "child" },
      });
      assert.equal(refSpans(row).length, 0);
      assert.equal(row.textContent, "@child was created");
    });
  });
});
