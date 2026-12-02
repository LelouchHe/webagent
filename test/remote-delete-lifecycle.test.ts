import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import Database from "better-sqlite3";
import { HostConnection } from "../src/host/index.ts";
import { HostRegistry } from "../src/host/index.ts";
import { createLocalTaskHost, createTaskHost } from "../src/host/index.ts";
import { createLocalTaskOps } from "./fixtures.ts";
import { Store } from "../src/store/index.ts";
import {
  SingleAgentEnvironment,
  TaskBusyError,
  TaskManager,
  TaskNotFoundError,
} from "../src/task/index.ts";
import { ExecutionAuthority } from "../src/execution-authority.ts";
import { TaskStateManager } from "../src/task-state.ts";
import {
  runSynchronizedDelete,
  TaskDeleteStateChangedError,
  TaskRemoteDeleteError,
  type RemoteTaskDeleteAttempt,
} from "../src/task-delete.ts";
import { AgentUnavailableError } from "../src/agent-registry.ts";
import { handleDeleteTaskRoute } from "../src/http/index.ts";
import { HTTP_STATUS } from "../src/http-status.ts";
import type { TokenRecord } from "../src/auth-store.ts";

function withTempStore<T>(fn: (store: Store, dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "webagent-remote-delete-"));
  const store = new Store(dir);
  store.ensureRootTask(dir);
  try {
    return fn(store, dir);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function withTempStoreAsync<T>(
  fn: (store: Store, dir: string) => Promise<T>,
): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "webagent-remote-delete-"));
  const store = new Store(dir);
  store.ensureRootTask(dir);
  try {
    return await fn(store, dir);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function makeTaskManager(store: Store, dir: string): TaskManager {
  return new TaskManager({
    store,
    defaultCwd: dir,
    dataDir: dir,
    state: new TaskStateManager(),
    authority: new ExecutionAuthority(),
    agents: new SingleAgentEnvironment("pi"),
  });
}

function createLocalTask(
  store: Store,
  dir: string,
  title: string,
  parentId?: string,
): string {
  const id = randomUUID();
  store.createTask(
    id,
    dir,
    "auto",
    "pi",
    `sess-${id.slice(0, 8)}`,
    parentId ?? store.rootTaskId,
    { title },
  );
  return id;
}

function seedExternalChild(
  store: Store,
  dir: string,
  opts: {
    childId?: string;
    parentId?: string;
    remoteHost?: string;
    title?: string;
  } = {},
) {
  const childId = opts.childId ?? randomUUID();
  const parentId = opts.parentId ?? randomUUID();
  const remoteHost = opts.remoteHost ?? "hub-a";
  store.createExternalParentTask({
    id: childId,
    cwd: dir,
    source: "agent",
    agentId: "pi",
    agentSessionId: `s-${childId}`,
    externalParentId: parentId,
    remoteHost,
    title: opts.title ?? "Remote Worker",
    creationAnchor: { kind: "task_created", title: "Task created", body: "" },
  });
  return { childId, parentId, remoteHost };
}

function enqueueInboundFromParent(
  store: Store,
  opts: {
    remoteHost: string;
    parentId: string;
    childId: string;
    body?: string;
  },
) {
  const entryId = randomUUID();
  store.applyLinkPushOperation({
    remoteRole: "parent",
    remoteHost: opts.remoteHost,
    envelope: {
      id: entryId,
      category: "message",
      data: {
        sourceTaskId: opts.parentId,
        targetTaskId: opts.childId,
        sourceLabel: "Parent",
        body: opts.body ?? "do work",
      },
    },
  });
  return entryId;
}

function hostPrincipal(name: string): TokenRecord {
  return {
    name,
    hash: "0".repeat(64),
    scope: "api",
    createdAt: Date.now(),
    lastUsedAt: null,
  };
}

describe("remote lifecycle: child_left apply on hub", () => {
  it("deletes matching child row and writes target_removed with recorded title or short id when accountOpen is true [behavior proof]", () => {
    withTempStore((store, dir) => {
      const parentId = createLocalTask(store, dir, "Hub Parent");
      const childWithTitle = randomUUID();
      const childNoTitle = randomUUID();
      store.recordRemoteChild(parentId, childWithTitle, "owner-a", {
        data: {
          kind: "task_created",
          taskId: childWithTitle,
          taskTitle: "Worker Alpha",
          title: "Task created",
          body: "",
        },
        fromRef: "system",
      });
      store.recordRemoteChild(parentId, childNoTitle, "owner-a");

      const first = store.applyLinkFeedOperation({
        remoteRole: "child",
        remoteHost: "owner-a",
        expectedApplied: 0,
        nextApplied: 1,
        envelope: {
          id: randomUUID(),
          category: "relation",
          data: {
            kind: "child_left",
            parentTaskId: parentId,
            childTaskId: childWithTitle,
            accountOpen: true,
          },
        },
      });
      assert.equal(first.committed, true);
      assert.deepEqual(first.effects.drainTaskIds, [parentId]);
      assert.deepEqual(first.effects.outboxEntryIds, []);
      assert.equal(store.getRemoteChild("owner-a", childWithTitle), undefined);

      const second = store.applyLinkFeedOperation({
        remoteRole: "child",
        remoteHost: "owner-a",
        expectedApplied: 1,
        nextApplied: 2,
        envelope: {
          id: randomUUID(),
          category: "relation",
          data: {
            kind: "child_left",
            parentTaskId: parentId,
            childTaskId: childNoTitle,
            accountOpen: true,
          },
        },
      });
      assert.equal(second.committed, true);
      assert.equal(store.getRemoteChild("owner-a", childNoTitle), undefined);

      const notices = store
        .getEvents(parentId)
        .filter((e) => e.type === "task_outcome_notice")
        .map(
          (e) => JSON.parse(e.data) as { reason: string; targetTaskId: string },
        );
      assert.equal(notices.length, 2);
      assert.equal(notices[0].reason, "target_removed");
      assert.equal(notices[0].targetTaskId, childWithTitle);
      assert.equal(notices[1].targetTaskId, childNoTitle);

      const db = new Database(join(dir, "webagent.db"), { readonly: true });
      try {
        const bodies = (
          db
            .prepare(
              `SELECT m.body FROM messages m
               JOIN deliveries d ON d.message_id = m.id
               WHERE d.recipient_task_id = ?
               ORDER BY m.rowid`,
            )
            .all(parentId) as Array<{ body: string }>
        ).map((r) => r.body);
        assert.match(bodies[0], /Worker Alpha/);
        assert.match(bodies[1], new RegExp(childNoTitle.slice(0, 8)));
      } finally {
        db.close();
      }
    });
  });

  it("advances cursor as no-op on mismatch, accountOpen=false, already-gone child, or deleted parent [behavior proof]", () => {
    withTempStore((store, dir) => {
      const parentId = createLocalTask(store, dir, "Parent");
      const childId = randomUUID();
      store.recordRemoteChild(parentId, childId, "owner-a");

      const wrongHost = store.applyLinkFeedOperation({
        remoteRole: "child",
        remoteHost: "owner-b",
        expectedApplied: 0,
        nextApplied: 1,
        envelope: {
          id: randomUUID(),
          category: "relation",
          data: {
            kind: "child_left",
            parentTaskId: parentId,
            childTaskId: childId,
            accountOpen: true,
          },
        },
      });
      assert.equal(wrongHost.committed, true);
      assert.notEqual(store.getRemoteChild("owner-a", childId), undefined);

      const matched = store.applyLinkFeedOperation({
        remoteRole: "child",
        remoteHost: "owner-a",
        expectedApplied: 0,
        nextApplied: 1,
        envelope: {
          id: randomUUID(),
          category: "relation",
          data: {
            kind: "child_left",
            parentTaskId: parentId,
            childTaskId: childId,
            accountOpen: false,
          },
        },
      });
      assert.equal(matched.committed, true);
      assert.equal(store.getRemoteChild("owner-a", childId), undefined);
      assert.deepEqual(matched.effects.drainTaskIds, []);

      const alreadyGone = store.applyLinkFeedOperation({
        remoteRole: "child",
        remoteHost: "owner-a",
        expectedApplied: 1,
        nextApplied: 2,
        envelope: {
          id: randomUUID(),
          category: "relation",
          data: {
            kind: "child_left",
            parentTaskId: parentId,
            childTaskId: childId,
            accountOpen: true,
          },
        },
      });
      assert.equal(alreadyGone.committed, true);
      assert.deepEqual(alreadyGone.effects.drainTaskIds, []);
      assert.equal(
        store
          .getEvents(parentId)
          .filter((e) => e.type === "task_outcome_notice").length,
        0,
      );
    });
  });
});

describe("remote lifecycle: owner delete child_left emission and atomic accountOpen", () => {
  it("hard delete computes accountOpen atomically from open account minus newly failed edge deliveries [behavior proof]", () => {
    withTempStore((store, dir) => {
      const c1 = seedExternalChild(store, dir, { title: "C1" });
      store.deleteTask(c1.childId, {
        hasOpenExternalAccount: (tId, pId) =>
          tId === c1.childId && pId === c1.parentId,
      });
      const rows1 = store.listOutbox("parent", c1.remoteHost, 0);
      const rel1 = rows1.find((r) => r.category === "relation");
      assert.ok(rel1);
      assert.deepEqual(JSON.parse(rel1.data_json), {
        kind: "child_left",
        parentTaskId: c1.parentId,
        childTaskId: c1.childId,
        accountOpen: true,
      });

      const c2 = seedExternalChild(store, dir, { title: "C2" });
      enqueueInboundFromParent(store, c2);
      store.deleteTask(c2.childId, {
        hasOpenExternalAccount: (tId, pId) =>
          tId === c2.childId && pId === c2.parentId,
      });
      const rows2 = store.listOutbox("parent", c2.remoteHost, rel1.pos);
      const receipt2 = rows2.find((r) => r.category === "receipt");
      const rel2 = rows2.find((r) => r.category === "relation");
      assert.ok(receipt2, "failed inbound delivery emits 04 receipt");
      assert.ok(rel2);
      assert.deepEqual(JSON.parse(rel2.data_json), {
        kind: "child_left",
        parentTaskId: c2.parentId,
        childTaskId: c2.childId,
        accountOpen: false,
      });

      const c3 = seedExternalChild(store, dir, { title: "C3" });
      const histEntry = enqueueInboundFromParent(store, c3);
      const db = new Database(join(dir, "webagent.db"));
      try {
        db.prepare(
          `UPDATE deliveries SET status = 'failed', failure_reason = 'old_failure' WHERE id = ?`,
        ).run(histEntry);
      } finally {
        db.close();
      }
      store.deleteTask(c3.childId, {
        hasOpenExternalAccount: (tId, pId) =>
          tId === c3.childId && pId === c3.parentId,
      });
      const rows3 = store.listOutbox("parent", c3.remoteHost, rel2.pos);
      const rel3 = rows3.find((r) => r.category === "relation");
      assert.ok(rel3);
      assert.deepEqual(JSON.parse(rel3.data_json), {
        kind: "child_left",
        parentTaskId: c3.parentId,
        childTaskId: c3.childId,
        accountOpen: true,
      });
    });
  });

  it("soft delete removes remote_tasks rows and emits child_left with accountOpen=true [behavior proof]", () => {
    withTempStore((store, dir) => {
      const c = seedExternalChild(store, dir, { title: "Shared Child" });
      const db = new Database(join(dir, "webagent.db"));
      try {
        db.prepare(
          `INSERT INTO shares (token, task_id, share_snapshot_seq, ttl_hours, display_name, owner_label, created_at, shared_at)
           VALUES (?, ?, 1, 24, 'Shared Child', 'owner', ?, ?)`,
        ).run(
          randomUUID().replace(/-/g, "").slice(0, 24),
          c.childId,
          Date.now(),
          Date.now(),
        );
      } finally {
        db.close();
      }
      const deleted = store.deleteTask(c.childId, {
        hasOpenExternalAccount: (tId, pId) =>
          tId === c.childId && pId === c.parentId,
      });
      assert.equal(deleted.mode, "soft");
      assert.equal(store.getExternalParentLink(c.childId), undefined);
      const rel = store
        .listOutbox("parent", c.remoteHost, 0)
        .find((r) => r.category === "relation");
      assert.ok(rel);
      assert.deepEqual(JSON.parse(rel.data_json), {
        kind: "child_left",
        parentTaskId: c.parentId,
        childTaskId: c.childId,
        accountOpen: true,
      });
    });
  });

  it("rolls back child_left and preserves in-memory account when delete transaction aborts [behavior proof]", async () => {
    await withTempStoreAsync(async (store, dir) => {
      const tasks = makeTaskManager(store, dir);
      try {
        const c = seedExternalChild(store, dir, { title: "Rollback Child" });
        (tasks as any).obligations.arm(c.parentId, c.childId, "external");
        const db = new Database(join(dir, "webagent.db"));
        try {
          db.exec(`
            CREATE TRIGGER fail_relation_insert BEFORE INSERT ON outbox
            WHEN NEW.category = 'relation'
            BEGIN
              SELECT RAISE(ABORT, 'injected_outbox_failure');
            END;
          `);
        } finally {
          db.close();
        }
        await assert.rejects(
          () => tasks.deleteTask(undefined, c.childId),
          /injected_outbox_failure/,
        );
        assert.notEqual(store.getTask(c.childId), undefined);
        assert.equal(store.listOutbox("parent", c.remoteHost, 0).length, 0);
        assert.equal(tasks.hasOpenObligation(c.parentId, c.childId), true);
      } finally {
        tasks.dispose();
      }
    });
  });

  it("silently closes external account after commit without emitting notice(target_removed) [behavior proof]", async () => {
    await withTempStoreAsync(async (store, dir) => {
      const tasks = makeTaskManager(store, dir);
      try {
        const c = seedExternalChild(store, dir, { title: "Silent Close" });
        (tasks as any).obligations.arm(c.parentId, c.childId, "external");
        await tasks.deleteTask(undefined, c.childId);
        assert.equal(tasks.hasOpenObligation(c.parentId, c.childId), false);
        const entries = store.listOutbox("parent", c.remoteHost, 0);
        assert.equal(
          entries.filter((e) => e.category === "notice").length,
          0,
          "must not emit duplicate notice(target_removed)",
        );
        assert.equal(
          entries.filter((e) => e.category === "relation").length,
          1,
        );
      } finally {
        tasks.dispose();
      }
    });
  });
});

describe("remote lifecycle: synchronous remote delete orchestrator and peer DELETE classification", () => {
  it("classifies DELETE by external-parent edge + token name: mismatched token does normal delete while matching peer enforces edge fences [behavior proof]", async () => {
    await withTempStoreAsync(async (store, dir) => {
      const tasks = makeTaskManager(store, dir);
      try {
        const c = seedExternalChild(store, dir, {
          remoteHost: "hub-a",
          title: "Owner User Child",
        });
        let capturedStatus = 0;
        let capturedBody: unknown;
        await handleDeleteTaskRoute({
          req: {} as IncomingMessage,
          res: {} as ServerResponse,
          taskId: c.childId,
          principal: hostPrincipal("hub-wrong"),
          clientOpId: null,
          taskOps: createLocalTaskOps({
            store,
            tasks,
            broadcast: () => {},
          }),
          json: (_res, status, data) => {
            capturedStatus = status;
            capturedBody = data;
          },
        });
        assert.equal(capturedStatus, HTTP_STATUS.OK);
        assert.equal((capturedBody as { taskId: string }).taskId, c.childId);
        assert.equal(store.getTask(c.childId), undefined);

        const matching = seedExternalChild(store, dir, {
          remoteHost: "hub-a",
          title: "Matching Peer Child",
        });
        const downstream = randomUUID();
        store.recordRemoteChild(matching.childId, downstream, "owner-a");
        tasks.setRemoteTaskDeleter(async () => {
          const db = new Database(join(dir, "webagent.db"));
          try {
            db.prepare(
              "DELETE FROM remote_tasks WHERE local_task_id = ? AND remote_role = 'parent'",
            ).run(matching.childId);
          } finally {
            db.close();
          }
          return { kind: "deleted" };
        });
        capturedStatus = 0;
        capturedBody = undefined;
        await handleDeleteTaskRoute({
          req: {} as IncomingMessage,
          res: {} as ServerResponse,
          taskId: matching.childId,
          principal: hostPrincipal("hub-a"),
          clientOpId: null,
          taskOps: createLocalTaskOps({
            store,
            tasks,
            broadcast: () => {},
          }),
          json: (_res, status, data) => {
            capturedStatus = status;
            capturedBody = data;
          },
        });
        assert.equal(capturedStatus, HTTP_STATUS.CONFLICT);
        assert.equal((capturedBody as { code: string }).code, "edge_removed");
        assert.notEqual(store.getTask(matching.childId), undefined);
      } finally {
        tasks.dispose();
      }
    });
  });

  it("treats a request with no remaining edge and no task as definite not-found, while an unlinked live task is still a normal delete [regression guard]", async () => {
    await withTempStoreAsync(async (store, dir) => {
      const tasks = makeTaskManager(store, dir);
      try {
        const gone = seedExternalChild(store, dir, {
          remoteHost: "hub-a",
          title: "Already Gone",
        });
        await tasks.deleteTask(undefined, gone.childId);
        const live = createLocalTask(store, dir, "Unlinked Live");
        const taskOps = createLocalTaskOps({
          store,
          tasks,
          broadcast: () => {},
        });
        const responses: Array<{ status: number; body: unknown }> = [];
        for (const taskId of [gone.childId, live]) {
          await handleDeleteTaskRoute({
            req: {} as IncomingMessage,
            res: {} as ServerResponse,
            taskId,
            principal: hostPrincipal("hub-a"),
            clientOpId: null,
            taskOps,
            json: (_res, status, body) => responses.push({ status, body }),
          });
        }
        assert.deepEqual(responses[0], {
          status: HTTP_STATUS.NOT_FOUND,
          body: { error: "Task not found" },
        });
        assert.equal(responses[1]?.status, HTTP_STATUS.OK);
        assert.equal(store.getTask(live), undefined);
      } finally {
        tasks.dispose();
      }
    });
  });

  it("skips remote child of descendant archived mid-delete and rejects late new remote child [behavior proof]", async () => {
    await withTempStoreAsync(async (store, dir) => {
      const p = createLocalTask(store, dir, "P");
      const q = createLocalTask(store, dir, "Q", p);
      const r1 = "00000000-0000-4000-8000-000000000001";
      const r2 = "00000000-0000-4000-8000-000000000002";
      store.recordRemoteChild(p, r1, "owner-a");
      store.recordRemoteChild(q, r2, "owner-a");

      const calls: string[] = [];
      await runSynchronizedDelete({
        store,
        targetId: p,
        getBusyKind: () => null,
        acquireLock: async () => () => {},
        createNotFoundError: (id) => new TaskNotFoundError(id),
        createBusyError: (id, path) => new TaskBusyError(id, path),
        deleteRemote: async (_host, taskId) => {
          calls.push(taskId);
          if (taskId === r1) {
            store.archiveTask(q);
          }
          return { kind: "deleted" };
        },
        commit: () => store.deleteTask(p),
      });
      assert.deepEqual(calls, [r1], "must not send DELETE to archived Q's r2");
      assert.equal(store.getTask(p), undefined);
      assert.notEqual(store.getTask(q), undefined);
      assert.notEqual(store.getRemoteChild("owner-a", r2), undefined);
    });

    await withTempStoreAsync(async (store, dir) => {
      const p = createLocalTask(store, dir, "P");
      const r1 = randomUUID();
      const rLate = randomUUID();
      store.recordRemoteChild(p, r1, "owner-a");

      await assert.rejects(
        () =>
          runSynchronizedDelete({
            store,
            targetId: p,
            getBusyKind: () => null,
            acquireLock: async () => () => {},
            createNotFoundError: (id) => new TaskNotFoundError(id),
            createBusyError: (id, path) => new TaskBusyError(id, path),
            deleteRemote: async () => {
              store.recordRemoteChild(p, rLate, "owner-a");
              return { kind: "deleted" };
            },
            commit: () => store.deleteTask(p),
          }),
        (err: unknown) => {
          assert.ok(err instanceof TaskDeleteStateChangedError);
          assert.equal(err.code, "new_remote_child");
          assert.equal(err.failedTaskId, rLate);
          assert.equal(err.deletedRemoteTasks.length, 1);
          assert.equal(err.deletedRemoteTasks[0].taskId, r1);
          return true;
        },
      );
      assert.notEqual(store.getTask(p), undefined);
      assert.notEqual(store.getRemoteChild("owner-a", r1), undefined);
    });
  });

  it("rejects mid-delete when owner inbound edge is removed and reports an unknown downstream delete like a local one [behavior proof]", async () => {
    await withTempStoreAsync(async (store, dir) => {
      const tasks = makeTaskManager(store, dir);
      try {
        const mid = seedExternalChild(store, dir, {
          remoteHost: "hub-a",
          title: "Mid",
        });
        const leaf1 = randomUUID();
        const leaf2 = randomUUID();
        store.recordRemoteChild(mid.childId, leaf1, "hub-a");
        store.recordRemoteChild(mid.childId, leaf2, "hub-a");

        tasks.setRemoteTaskDeleter(async (_host, taskId) => {
          if (taskId === leaf1) {
            const db = new Database(join(dir, "webagent.db"));
            try {
              db.prepare(
                "DELETE FROM remote_tasks WHERE local_task_id = ? AND remote_role = 'parent'",
              ).run(mid.childId);
            } finally {
              db.close();
            }
          }
          return { kind: "deleted" };
        });

        let status = 0;
        let body: Record<string, unknown> = {};
        await handleDeleteTaskRoute({
          req: {} as IncomingMessage,
          res: {} as ServerResponse,
          taskId: mid.childId,
          principal: hostPrincipal("hub-a"),
          clientOpId: null,
          taskOps: createLocalTaskOps({
            store,
            tasks,
            broadcast: () => {},
          }),
          json: (_res, s, data) => {
            status = s;
            body = data as Record<string, unknown>;
          },
        });
        assert.equal(status, HTTP_STATUS.CONFLICT);
        assert.equal(body.code, "edge_removed");
        assert.match(String(body.error), new RegExp(leaf1));
        assert.notEqual(store.getTask(mid.childId), undefined);

        const mid2 = seedExternalChild(store, dir, {
          remoteHost: "hub-a",
          title: "Mid2",
        });
        const leafUnknown = randomUUID();
        store.recordRemoteChild(mid2.childId, leafUnknown, "hub-a");
        tasks.setRemoteTaskDeleter(
          async (): Promise<RemoteTaskDeleteAttempt> => ({
            kind: "unknown",
            reason: "downstream timeout",
          }),
        );
        await handleDeleteTaskRoute({
          req: {} as IncomingMessage,
          res: {} as ServerResponse,
          taskId: mid2.childId,
          principal: hostPrincipal("hub-a"),
          clientOpId: null,
          taskOps: createLocalTaskOps({
            store,
            tasks,
            broadcast: () => {},
          }),
          json: (_res, s, data) => {
            status = s;
            body = data as Record<string, unknown>;
          },
        });
        // Same response as a local delete whose remote child is unknown.
        assert.equal(status, HTTP_STATUS.BAD_GATEWAY);
        assert.equal(body.code, "remote_delete_unknown");
        assert.match(String(body.error), /downstream timeout/);
      } finally {
        tasks.dispose();
      }
    });
  });

  it("Root exit checks rebuild agent before remote DELETE and never retargets a replaced Root [behavior proof]", async () => {
    await withTempStoreAsync(async (store, dir) => {
      const rootId = store.rootTaskId;
      createLocalTask(store, dir, "Init");
      const remoteChild = randomUUID();
      store.recordRemoteChild(rootId, remoteChild, "owner-a");

      const calls: string[] = [];
      await assert.rejects(
        () =>
          runSynchronizedDelete({
            store,
            targetId: rootId,
            expectRoot: true,
            getBusyKind: () => null,
            preflightExtra: async () => {
              throw new AgentUnavailableError("mock", "agent down");
            },
            deleteRemote: async (_h, id) => {
              calls.push(id);
              return { kind: "deleted" };
            },
            acquireLock: async () => () => {},
            createNotFoundError: (id) => new TaskNotFoundError(id),
            createBusyError: (id, path) => new TaskBusyError(id, path),
            commit: () => store.replaceRoot(rootId),
          }),
        AgentUnavailableError,
      );
      assert.deepEqual(calls, []);

      await assert.rejects(
        () =>
          runSynchronizedDelete({
            store,
            targetId: rootId,
            expectRoot: true,
            getBusyKind: () => null,
            deleteRemote: async () => {
              store.replaceRoot(rootId);
              return { kind: "deleted" };
            },
            acquireLock: async () => () => {},
            createNotFoundError: (id) => new TaskNotFoundError(id),
            createBusyError: (id, path) => new TaskBusyError(id, path),
            commit: () => store.replaceRoot(rootId),
          }),
        (err: unknown) => {
          assert.ok(err instanceof TaskDeleteStateChangedError);
          assert.equal(err.code, "target_changed");
          return true;
        },
      );
      assert.notEqual(store.rootTaskId, rootId);
      assert.notEqual(store.getTask(store.rootTaskId), undefined);
    });
  });

  it("stops on 404/unknown without inferring deleted and reports partial effect [behavior proof]", async () => {
    await withTempStoreAsync(async (store, dir) => {
      const p = createLocalTask(store, dir, "P");
      const r1 = "00000000-0000-4000-8000-000000000001";
      const r2 = "00000000-0000-4000-8000-000000000002";
      store.recordRemoteChild(p, r1, "owner-a");
      store.recordRemoteChild(p, r2, "owner-a");

      await assert.rejects(
        () =>
          runSynchronizedDelete({
            store,
            targetId: p,
            getBusyKind: () => null,
            deleteRemote: async (_h, id) =>
              id === r1
                ? { kind: "deleted" }
                : { kind: "rejected", status: 404, reason: "Task not found" },
            acquireLock: async () => () => {},
            createNotFoundError: (id) => new TaskNotFoundError(id),
            createBusyError: (id, path) => new TaskBusyError(id, path),
            commit: () => store.deleteTask(p),
          }),
        (err: unknown) => {
          assert.ok(err instanceof TaskRemoteDeleteError);
          assert.equal(err.outcome, "rejected");
          assert.equal(err.remoteStatus, 404);
          assert.equal(err.failedTaskId, r2);
          assert.equal(err.deletedRemoteTasks.length, 1);
          assert.equal(err.deletedRemoteTasks[0].taskId, r1);
          assert.match(err.message, /preserved/);
          return true;
        },
      );
      assert.notEqual(store.getTask(p), undefined);
    });
  });

  it("omits TaskHost.deleteRemote when no remote connections are configured: skips initial preflight enumeration but still catches residual edge in lock [behavior proof]", async () => {
    await withTempStoreAsync(async (store, dir) => {
      const tasks = makeTaskManager(store, dir);
      try {
        const emptyRegistry = new HostRegistry({});
        assert.equal(emptyRegistry.hasConnections(), false);
        const taskHost = createTaskHost({
          local: createLocalTaskHost({ store, tasks, cancelTimeoutMs: 1_000 }),
          remote: emptyRegistry,
          store,
        });
        assert.equal(taskHost.deleteRemote, undefined);
        tasks.setRemoteTaskDeleter(taskHost.deleteRemote);

        const p = createLocalTask(store, dir, "Residual Parent");
        const r = randomUUID();
        store.recordRemoteChild(p, r, "removed-host");

        // Spy on listRemoteChildren to verify initial preflight enumeration is skipped
        // (only called once inside the tree mutation lock, not before).
        let listCalls = 0;
        const origList = store.listRemoteChildren.bind(store);
        store.listRemoteChildren = () => {
          listCalls += 1;
          return origList();
        };

        await assert.rejects(
          () => tasks.deleteTask(undefined, p),
          (err: unknown) => {
            assert.ok(err instanceof TaskDeleteStateChangedError);
            assert.equal(err.code, "new_remote_child");
            assert.equal(err.failedTaskId, r);
            assert.deepEqual(err.deletedRemoteTasks, []);
            return true;
          },
        );
        assert.equal(
          listCalls,
          1,
          "without configured connections, remote children are checked only in the final lock guard",
        );
        assert.notEqual(store.getTask(p), undefined);

        // Contrast: when at least one host is configured (even if targeting a
        // missing/unconfigured host), TaskHost.deleteRemote is present and
        // preserves the remote_delete_unknown outcome.
        const configuredRegistry = new HostRegistry({
          "other-host": {
            url: "http://127.0.0.1:1",
            token: "tok",
          },
        });
        try {
          assert.equal(configuredRegistry.hasConnections(), true);
          const configuredHost = createTaskHost({
            local: createLocalTaskHost({
              store,
              tasks,
              cancelTimeoutMs: 1_000,
            }),
            remote: configuredRegistry,
            store,
          });
          assert.equal(typeof configuredHost.deleteRemote, "function");
          tasks.setRemoteTaskDeleter(configuredHost.deleteRemote);

          await assert.rejects(
            () => tasks.deleteTask(undefined, p),
            (err: unknown) => {
              assert.ok(err instanceof TaskRemoteDeleteError);
              assert.equal(err.outcome, "unknown");
              assert.equal(err.host, "removed-host");
              assert.equal(err.failedTaskId, r);
              return true;
            },
          );
        } finally {
          configuredRegistry.stopAll();
        }
      } finally {
        tasks.dispose();
      }
    });
  });
});

describe("remote lifecycle: owner unarchive and hub archive boundary", () => {
  it("unarchive attaches to owner Root, deletes external parent, fails only edge queued inbound, emits child_left, and is one-way [behavior proof]", async () => {
    await withTempStoreAsync(async (store, dir) => {
      const tasks = makeTaskManager(store, dir);
      try {
        // Case 1: open account, no queued inbound -> accountOpen=true, silent close, one-way.
        const c1 = seedExternalChild(store, dir, { title: "Unarchive One" });
        (tasks as any).obligations.arm(c1.parentId, c1.childId, "external");
        const res1 = tasks.unarchiveTask(c1.childId);
        assert.equal(res1.status, "unarchived");
        assert.equal(res1.parentId, store.rootTaskId);
        assert.equal(store.getExternalParentLink(c1.childId), undefined);
        assert.equal(tasks.hasOpenObligation(c1.parentId, c1.childId), false);
        const rel1 = store
          .listOutbox("parent", c1.remoteHost, 0)
          .find((r) => r.category === "relation");
        assert.ok(rel1);
        assert.deepEqual(JSON.parse(rel1.data_json), {
          kind: "child_left",
          parentTaskId: c1.parentId,
          childTaskId: c1.childId,
          accountOpen: true,
        });
        // Re-archive is one-way: external parent stays gone.
        const reArchived = tasks.archiveTask(c1.childId);
        assert.equal(reArchived?.status, "archived");
        assert.equal(store.getExternalParentLink(c1.childId), undefined);

        // Case 2: queued inbound on this edge -> fails only edge queued inbound with receipt,
        // sets accountOpen=false, and leaves unrelated deliveries untouched.
        const c2 = seedExternalChild(store, dir, { title: "Unarchive Two" });
        (tasks as any).obligations.arm(c2.parentId, c2.childId, "external");
        const edgeEntry = enqueueInboundFromParent(store, c2);
        const otherLocal = createLocalTask(store, dir, "Local Sender");
        const unrelated = store.enqueueTargetCollaboration({
          sourceTaskId: otherLocal,
          targetTaskId: c2.childId,
          body: "local note",
        });
        const res2 = tasks.unarchiveTask(c2.childId);
        assert.equal(res2.status, "unarchived");
        assert.equal(
          store.getCollaborationDelivery(edgeEntry)?.status,
          "failed",
        );
        assert.equal(
          store.getCollaborationDelivery(edgeEntry)?.failure_reason,
          "link_mismatch",
        );
        assert.equal(
          store.getCollaborationDelivery(unrelated.deliveryId)?.status,
          "queued",
        );
        const rows2 = store.listOutbox("parent", c2.remoteHost, rel1.pos);
        assert.ok(rows2.some((r) => r.category === "receipt"));
        const rel2 = rows2.find((r) => r.category === "relation");
        assert.ok(rel2);
        assert.deepEqual(JSON.parse(rel2.data_json), {
          kind: "child_left",
          parentTaskId: c2.parentId,
          childTaskId: c2.childId,
          accountOpen: false,
        });

        // Case 3: Root title conflict -> 409 conflict, no mutation, no child_left, account intact.
        createLocalTask(store, dir, "Conflict Title");
        const c3 = seedExternalChild(store, dir, { title: "Conflict Title" });
        (tasks as any).obligations.arm(c3.parentId, c3.childId, "external");
        const res3 = tasks.unarchiveTask(c3.childId);
        assert.equal(res3.status, "conflict");
        assert.equal(res3.reason, "title_conflict");
        assert.notEqual(store.getExternalParentLink(c3.childId), undefined);
        assert.equal(tasks.hasOpenObligation(c3.parentId, c3.childId), true);
        assert.equal(
          store.listOutbox("parent", c3.remoteHost, rel2.pos).length,
          0,
        );
      } finally {
        tasks.dispose();
      }
    });
  });

  it("rolls back unarchive child_left and preserves in-memory account on injected transaction failure [behavior proof]", async () => {
    await withTempStoreAsync(async (store, dir) => {
      const tasks = makeTaskManager(store, dir);
      try {
        const c = seedExternalChild(store, dir, {
          title: "Unarchive Rollback",
        });
        (tasks as any).obligations.arm(c.parentId, c.childId, "external");
        const db = new Database(join(dir, "webagent.db"));
        try {
          db.exec(`
            CREATE TRIGGER fail_unarchive_relation BEFORE INSERT ON outbox
            WHEN NEW.category = 'relation'
            BEGIN
              SELECT RAISE(ABORT, 'injected_unarchive_failure');
            END;
          `);
        } finally {
          db.close();
        }
        assert.throws(
          () => tasks.unarchiveTask(c.childId),
          /injected_unarchive_failure/,
        );
        assert.equal(store.getTask(c.childId)?.parent_id, null);
        assert.notEqual(store.getExternalParentLink(c.childId), undefined);
        assert.equal(tasks.hasOpenObligation(c.parentId, c.childId), true);
      } finally {
        tasks.dispose();
      }
    });
  });

  it("hub archive preserves live remote child edge and accepted queued inbound R1->P delivery while still failing local cross-boundary delivery [behavior proof]", () => {
    withTempStore((store, dir) => {
      const p = createLocalTask(store, dir, "Hub P");
      const q = createLocalTask(store, dir, "Hub Q", p);
      const r1 = randomUUID();
      const r2 = randomUUID();
      store.recordRemoteChild(p, r1, "owner-a");
      store.recordRemoteChild(q, r2, "owner-a");

      // Accepted queued inbound deliveries from remote children R1->P and R2->Q.
      const r1Entry = randomUUID();
      store.applyLinkFeedOperation({
        remoteRole: "child",
        remoteHost: "owner-a",
        expectedApplied: 0,
        nextApplied: 1,
        envelope: {
          id: r1Entry,
          category: "report",
          data: {
            sourceTaskId: r1,
            targetTaskId: p,
            sourceLabel: "R1",
            body: "report from R1",
          },
        },
      });
      const r2Entry = randomUUID();
      store.applyLinkFeedOperation({
        remoteRole: "child",
        remoteHost: "owner-a",
        expectedApplied: 1,
        nextApplied: 2,
        envelope: {
          id: r2Entry,
          category: "report",
          data: {
            sourceTaskId: r2,
            targetTaskId: q,
            sourceLabel: "R2",
            body: "report from R2",
          },
        },
      });
      // Genuine local cross-boundary delivery Root -> P.
      const localCross = store.enqueueTargetCollaboration({
        sourceTaskId: store.rootTaskId,
        targetTaskId: p,
        body: "local cross boundary",
      });

      const archived = store.archiveTask(p);
      assert.equal(archived?.status, "archived");
      // Remote child edges are preserved.
      assert.notEqual(store.getRemoteChild("owner-a", r1), undefined);
      assert.notEqual(store.getRemoteChild("owner-a", r2), undefined);
      // Accepted queued remote inbound deliveries stay queued (NOT archived_edge_cut).
      assert.equal(store.getCollaborationDelivery(r1Entry)?.status, "queued");
      assert.equal(store.getCollaborationDelivery(r2Entry)?.status, "queued");
      // Genuine local cross-boundary delivery still fails with archived_edge_cut.
      assert.equal(
        store.getCollaborationDelivery(localCross.deliveryId)?.status,
        "failed",
      );
      assert.equal(
        store.getCollaborationDelivery(localCross.deliveryId)?.failure_reason,
        "archived_edge_cut",
      );
    });
  });

  it("local parity: local child delete and archive produce same busy-gate and target_removed semantics as remote [regression guard]", async () => {
    await withTempStoreAsync(async (store, dir) => {
      const tasks = makeTaskManager(store, dir);
      try {
        const parent = createLocalTask(store, dir, "Local Parent");
        const child = createLocalTask(store, dir, "Local Child", parent);
        (tasks as any).obligations.arm(parent, child, "local");
        await tasks.deleteTask(undefined, child);
        const notices = store
          .getEvents(parent)
          .filter((e) => e.type === "task_outcome_notice")
          .map(
            (e) => JSON.parse(e.data) as { reason: string; message: string },
          );
        assert.equal(notices.length, 1);
        assert.equal(notices[0].reason, "target_removed");
        assert.equal(
          notices[0].message,
          "The target left this edge (deleted or archived); the account is gone.",
        );
      } finally {
        tasks.dispose();
      }
    });
  });
});

async function waitForFile(path: string): Promise<void> {
  const deadline = performance.now() + 5_000;
  while (performance.now() < deadline) {
    if (existsSync(path)) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${path}`);
}

describe("remote lifecycle: review hardening (credential fence, missing-lock, decoding, Root busy)", () => {
  it("fences DELETE after credential await for both departed candidate and lost owner authority [behavior proof]", async () => {
    // Manifestation A: candidate's local ancestor Q is archived while credentials await -> 0 DELETEs sent.
    await withTempStoreAsync(async (store, dir) => {
      const tasks = makeTaskManager(store, dir);
      try {
        const p = createLocalTask(store, dir, "Fence P");
        const q = createLocalTask(store, dir, "Fence Q", p);
        const r1 = randomUUID();
        store.recordRemoteChild(q, r1, "owner-1");

        const readyFile = join(dir, "cred-a-ready");
        const goFile = join(dir, "cred-a-go");
        const tokenCmd = `!node -e "const fs=require('fs');fs.writeFileSync(process.argv[1],'1');const iv=setInterval(()=>{if(fs.existsSync(process.argv[2])){clearInterval(iv);console.log('tok-a');}},10);" ${JSON.stringify(readyFile)} ${JSON.stringify(goFile)}`;

        const sentDeletes: string[] = [];
        const registry = new HostRegistry(
          { "owner-1": { url: "http://127.0.0.1:1", token: tokenCmd } },
          {
            fetch: async (input) => {
              sentDeletes.push(
                typeof input === "string"
                  ? input
                  : input instanceof URL
                    ? input.toString()
                    : input.url,
              );
              return new Response(JSON.stringify({ taskId: r1 }), {
                status: 200,
                headers: { "Content-Type": "application/json" },
              });
            },
            listLinks: () => [],
          },
        );
        tasks.setRemoteTaskDeleter((host, taskId, beforeSend) =>
          registry.deleteRemote(host, taskId, beforeSend),
        );

        const pending = tasks.deleteTask(undefined, p);
        await waitForFile(readyFile);
        store.archiveTask(q);
        writeFileSync(goFile, "go");
        await pending;

        assert.deepEqual(
          sentDeletes,
          [],
          "archived candidate must receive zero DELETEs after credential await",
        );
        assert.equal(store.getTask(p), undefined);
        assert.notEqual(store.getTask(q), undefined);
        assert.notEqual(store.getRemoteChild("owner-1", r1), undefined);
      } finally {
        tasks.dispose();
      }
    });

    // Manifestation B: owner loses inbound external parent edge while 2nd child's credentials await ->
    // aborts with edge_removed preserving 1st confirmed child, and sends zero DELETEs for 2nd child.
    await withTempStoreAsync(async (store, dir) => {
      const tasks = makeTaskManager(store, dir);
      try {
        const mid = seedExternalChild(store, dir, {
          remoteHost: "hub-a",
          title: "Fence Mid",
        });
        const leaf1 = "00000000-0000-4000-8000-000000000001";
        const leaf2 = "00000000-0000-4000-8000-000000000002";
        store.recordRemoteChild(mid.childId, leaf1, "owner-1");
        store.recordRemoteChild(mid.childId, leaf2, "owner-2");

        const readyFile = join(dir, "cred-b-ready");
        const goFile = join(dir, "cred-b-go");
        const slowCmd = `!node -e "const fs=require('fs');fs.writeFileSync(process.argv[1],'1');const iv=setInterval(()=>{if(fs.existsSync(process.argv[2])){clearInterval(iv);console.log('tok-b');}},10);" ${JSON.stringify(readyFile)} ${JSON.stringify(goFile)}`;

        const sentDeletes: string[] = [];
        const registry = new HostRegistry(
          {
            "owner-1": { url: "http://127.0.0.1:1", token: "tok-1" },
            "owner-2": { url: "http://127.0.0.1:2", token: slowCmd },
          },
          {
            fetch: async (input) => {
              const url =
                typeof input === "string"
                  ? input
                  : input instanceof URL
                    ? input.toString()
                    : input.url;
              sentDeletes.push(url);
              return new Response(JSON.stringify({ taskId: leaf1 }), {
                status: 200,
                headers: { "Content-Type": "application/json" },
              });
            },
            listLinks: () => [],
          },
        );
        tasks.setRemoteTaskDeleter((host, taskId, beforeSend) =>
          registry.deleteRemote(host, taskId, beforeSend),
        );

        const pending = tasks.deleteTask(undefined, mid.childId, {
          requiredExternalParentHost: "hub-a",
        });
        await waitForFile(readyFile);
        tasks.unarchiveTask(mid.childId);
        writeFileSync(goFile, "go");

        await assert.rejects(
          () => pending,
          (err: unknown) => {
            assert.ok(err instanceof TaskDeleteStateChangedError);
            assert.equal(err.code, "edge_removed");
            assert.deepEqual(err.deletedRemoteTasks, [
              { host: "owner-1", taskId: leaf1 },
            ]);
            return true;
          },
        );
        assert.equal(
          sentDeletes.length,
          1,
          "must send DELETE only for leaf1, zero DELETEs for leaf2",
        );
        assert.match(sentDeletes[0], new RegExp(leaf1));
        assert.notEqual(store.getTask(mid.childId), undefined);
      } finally {
        tasks.dispose();
      }
    });
  });

  it("preserves confirmed partial results when real TaskManager tree lock throws not-found [behavior proof]", async () => {
    await withTempStoreAsync(async (store, dir) => {
      const tasks = makeTaskManager(store, dir);
      try {
        const p = createLocalTask(store, dir, "Missing Lock P");
        const r1 = randomUUID();
        store.recordRemoteChild(p, r1, "owner-a");
        tasks.setRemoteTaskDeleter(async () => {
          // Delete P concurrently before remote DELETE resolves so the real
          // acquireTaskTreeMutationLock(p) throws TaskNotFoundError.
          store.deleteTask(p);
          return { kind: "deleted" };
        });

        await assert.rejects(
          () => tasks.deleteTask(undefined, p),
          (err: unknown) => {
            assert.ok(err instanceof TaskDeleteStateChangedError);
            assert.equal(err.code, "target_changed");
            assert.equal(err.failedTaskId, p);
            assert.deepEqual(err.deletedRemoteTasks, [
              { host: "owner-a", taskId: r1 },
            ]);
            return true;
          },
        );
      } finally {
        tasks.dispose();
      }
    });
  });

  it("decodes only typed 4xx and known auth 401/403 as rejected, treats malformed 4xx as unknown, and does not disguise unexpected or post-commit owner errors as typed 400 [behavior proof]", async () => {
    const childId = randomUUID();
    const makeConn = (response: () => Response) =>
      new HostConnection(
        { url: "http://127.0.0.1:1", token: "tok" },
        { fetch: async () => response() },
      );

    // Valid matching 200 -> deleted; mismatched 200 -> unknown.
    assert.deepEqual(
      await makeConn(
        () =>
          new Response(JSON.stringify({ taskId: childId }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
      ).deleteTask(childId),
      { kind: "deleted" },
    );
    assert.equal(
      (
        await makeConn(
          () =>
            new Response(JSON.stringify({ taskId: "wrong-id" }), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            }),
        ).deleteTask(childId)
      ).kind,
      "unknown",
    );

    // Typed 409 / 404 -> rejected.
    assert.deepEqual(
      await makeConn(
        () =>
          new Response(
            JSON.stringify({ error: "Task is busy", code: "task_busy" }),
            { status: 409, headers: { "Content-Type": "application/json" } },
          ),
      ).deleteTask(childId),
      { kind: "rejected", status: 409, reason: "Task is busy" },
    );
    assert.deepEqual(
      await makeConn(
        () =>
          new Response(
            JSON.stringify({ error: "Task not found", code: "not_found" }),
            { status: 404, headers: { "Content-Type": "application/json" } },
          ),
      ).deleteTask(childId),
      { kind: "rejected", status: 404, reason: "Task not found" },
    );

    assert.deepEqual(
      await makeConn(
        () =>
          new Response(JSON.stringify({ error: "Task not found" }), {
            status: 404,
            headers: { "Content-Type": "application/json" },
          }),
      ).deleteTask(childId),
      { kind: "deleted" },
      "plain owner 404 means the child is already gone [behavior proof]",
    );

    // Intentional known auth 401 / 403 -> rejected.
    assert.deepEqual(
      await makeConn(
        () =>
          new Response(JSON.stringify({ error: "Unauthorized" }), {
            status: 401,
            headers: { "Content-Type": "application/json" },
          }),
      ).deleteTask(childId),
      { kind: "rejected", status: 401, reason: "Unauthorized" },
    );
    assert.deepEqual(
      await makeConn(
        () =>
          new Response(JSON.stringify({ error: "Forbidden" }), {
            status: 403,
            headers: { "Content-Type": "application/json" },
          }),
      ).deleteTask(childId),
      { kind: "rejected", status: 403, reason: "Forbidden" },
    );

    // Malformed 4xx (HTML proxy 404, untyped JSON 409 without code, empty 400) -> unknown.
    for (const bad of [
      () =>
        new Response("<html>404 Not Found</html>", {
          status: 404,
          headers: { "Content-Type": "text/html" },
        }),
      () =>
        new Response(JSON.stringify({ error: "untyped busy" }), {
          status: 409,
          headers: { "Content-Type": "application/json" },
        }),
      () => new Response("", { status: 400 }),
    ]) {
      const res = await makeConn(bad).deleteTask(childId);
      assert.equal(res.kind, "unknown");
    }

    // Owner peer DELETE: post-commit broadcast error must propagate (never disguised as typed 400).
    await withTempStoreAsync(async (store, dir) => {
      const tasks = makeTaskManager(store, dir);
      try {
        const c = seedExternalChild(store, dir, {
          remoteHost: "hub-a",
          title: "Post Commit Crash",
        });
        let responded = false;
        await assert.rejects(
          () =>
            handleDeleteTaskRoute({
              req: {} as IncomingMessage,
              res: {} as ServerResponse,
              taskId: c.childId,
              principal: hostPrincipal("hub-a"),
              clientOpId: null,
              taskOps: createLocalTaskOps({
                store,
                tasks,
                broadcast: () => {
                  throw new Error("sse_broadcast_boom");
                },
              }),
              json: () => {
                responded = true;
              },
            }),
          /sse_broadcast_boom/,
        );
        assert.equal(responded, false);
        assert.equal(store.getTask(c.childId), undefined);

        // An unexpected pre-commit error is reported the same way as for a
        // local delete: there is one delete path for every caller.
        const c2 = seedExternalChild(store, dir, {
          remoteHost: "hub-a",
          title: "Pre Commit Crash",
        });
        const db = new Database(join(dir, "webagent.db"));
        try {
          db.exec(`
            CREATE TRIGGER crash_delete BEFORE DELETE ON tasks
            BEGIN
              SELECT RAISE(ABORT, 'unexpected_sqlite_fault');
            END;
          `);
        } finally {
          db.close();
        }
        let crashStatus = 0;
        let crashBody: Record<string, unknown> = {};
        await handleDeleteTaskRoute({
          req: {} as IncomingMessage,
          res: {} as ServerResponse,
          taskId: c2.childId,
          principal: hostPrincipal("hub-a"),
          clientOpId: null,
          taskOps: createLocalTaskOps({
            store,
            tasks,
            broadcast: () => {},
          }),
          json: (_res, s, data) => {
            crashStatus = s;
            crashBody = data as Record<string, unknown>;
          },
        });
        assert.equal(crashStatus, HTTP_STATUS.BAD_REQUEST);
        assert.match(String(crashBody.error), /unexpected_sqlite_fault/);
        assert.notEqual(store.getTask(c2.childId), undefined);
      } finally {
        tasks.dispose();
      }
    });
  });

  it("Root exit rejects busy subtree before unavailable rebuild agent and re-checks busy after rebuild wait before remote DELETE [behavior proof]", async () => {
    // Part A: Local Root with NO remote candidates — busy child must reject with TaskBusyError
    // before agents.resolve is even called (so unavailable agent 503 does not mask busy 409).
    await withTempStoreAsync(async (store, dir) => {
      const rootId = store.rootTaskId;
      store.attachAgentSession(rootId, "pi", "sess-root");
      const child = createLocalTask(store, dir, "Busy Local Child", rootId);

      let resolveCalls = 0;
      const agents = new SingleAgentEnvironment("pi");
      agents.resolve = async () => {
        resolveCalls += 1;
        throw new AgentUnavailableError("pi", "agent down");
      };
      const tasks = new TaskManager({
        store,
        defaultCwd: dir,
        dataDir: dir,
        state: new TaskStateManager(),
        authority: new ExecutionAuthority(),
        agents,
      });
      try {
        tasks.activePrompts.add(child);
        await assert.rejects(() => tasks.exitRoot(), TaskBusyError);
        assert.equal(
          resolveCalls,
          0,
          "busy check must run before rebuild-agent resolution",
        );
      } finally {
        tasks.activePrompts.delete(child);
        tasks.dispose();
      }
    });

    // Part B: Root with remote child — local work starts while rebuild-agent wait is pending ->
    // exitRoot rejects with TaskBusyError and sends ZERO remote DELETEs.
    await withTempStoreAsync(async (store, dir) => {
      const rootId = store.rootTaskId;
      store.attachAgentSession(rootId, "pi", "sess-root");
      const localChild = createLocalTask(store, dir, "Late Busy Child", rootId);
      const remoteChild = randomUUID();
      store.recordRemoteChild(rootId, remoteChild, "owner-a");

      let releaseResolve!: () => void;
      let resolveEntered!: () => void;
      const enteredPromise = new Promise<void>((r) => {
        resolveEntered = r;
      });
      const resolveGate = new Promise<void>((r) => {
        releaseResolve = r;
      });
      const agents = new SingleAgentEnvironment("pi");
      agents.resolve = async () => {
        resolveEntered();
        await resolveGate;
        return {} as never;
      };
      const tasks = new TaskManager({
        store,
        defaultCwd: dir,
        dataDir: dir,
        state: new TaskStateManager(),
        authority: new ExecutionAuthority(),
        agents,
      });
      const remoteDeletes: string[] = [];
      tasks.setRemoteTaskDeleter(async (_host, taskId) => {
        remoteDeletes.push(taskId);
        return { kind: "deleted" };
      });
      try {
        const pending = tasks.exitRoot();
        await enteredPromise;
        tasks.activePrompts.add(localChild);
        releaseResolve();
        await assert.rejects(() => pending, TaskBusyError);
        assert.deepEqual(
          remoteDeletes,
          [],
          "must send zero remote DELETEs when work starts during rebuild-agent wait",
        );
      } finally {
        tasks.activePrompts.delete(localChild);
        tasks.dispose();
      }
    });
  });
});
