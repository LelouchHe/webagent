import Database from "better-sqlite3";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { scenario, type Json, type JsonObject } from "../types.ts";
import {
  EMPTY_MOCK,
  hostTokenPath,
  provisionHostToken,
  waitForHost,
} from "../multi-host.ts";

interface State {
  parentId: string;
  ownerDb: string;
  hubDb: string;
  ownerAuth: string;
  hubAuth: string;
  tokenPath: string;
}

function readRows(dbPath: string, sql: string): Json {
  const db = new Database(dbPath, { readonly: true });
  try {
    return db.prepare(sql).all() as Json;
  } finally {
    db.close();
  }
}

function readTaskId(dbPath: string, title: string): string {
  const rows = readRows(
    dbPath,
    `SELECT id FROM tasks WHERE title = '${title.replace(/'/g, "''")}'`,
  );
  const first = Array.isArray(rows) ? rows[0] : undefined;
  if (
    !first ||
    typeof first !== "object" ||
    typeof (first as JsonObject).id !== "string"
  ) {
    throw new Error(`task missing (${title}): ${JSON.stringify(rows)}`);
  }
  return (first as JsonObject).id as string;
}

async function waitForRows(dbPath: string, sql: string): Promise<Json> {
  const deadline = performance.now() + 10_000;
  while (performance.now() < deadline) {
    const rows = readRows(dbPath, sql);
    if (Array.isArray(rows) && rows.length > 0) return rows;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`rows did not arrive: ${sql}`);
}

async function waitSettled(state: State): Promise<void> {
  const ownerMax = (
    readRows(
      state.ownerDb,
      `SELECT COALESCE(MAX(pos), 0) AS pos FROM outbox WHERE remote_role = 'parent'`,
    ) as Array<{ pos: number }>
  )[0].pos;
  await waitForRows(
    state.hubDb,
    `SELECT 1 WHERE COALESCE((SELECT applied_pos FROM outbox_cursors WHERE remote_role = 'child' AND remote_host = 'owner'), 0) >= ${ownerMax}`,
  );
  await waitForRows(
    state.hubDb,
    `SELECT 1 WHERE COALESCE((SELECT pushed_pos FROM outbox_cursors WHERE remote_role = 'child' AND remote_host = 'owner'), 0)
       >= COALESCE((SELECT MAX(pos) FROM outbox WHERE remote_role = 'child' AND remote_host = 'owner'), 0)`,
  );
}

export default scenario<State>({
  mock: EMPTY_MOCK,
  forwarders: {
    link: {
      target: "owner",
      postPath: "/api/v1/link/entries",
      watchPath: "/api/v1/events/stream?source=link",
    },
  },
  instances: {
    owner: {
      mock: {
        prompts: [
          {
            match: "queued while post down",
            actions: [
              {
                type: "mcp",
                calls: [
                  {
                    tool: "task_update",
                    arguments: {
                      status: "done",
                      body: "Handled after post reconnect.",
                    },
                  },
                ],
              },
              { type: "reply", text: "Post reconnect done." },
            ],
          },
          {
            match: "drop first 202",
            actions: [
              {
                type: "mcp",
                calls: [
                  {
                    tool: "task_update",
                    arguments: {
                      status: "done",
                      body: "Handled after dropped 202.",
                    },
                  },
                ],
              },
              { type: "reply", text: "Dropped 202 done." },
            ],
          },
          {
            match: "finish offline watch one",
            actions: [
              {
                type: "mcp",
                calls: [
                  {
                    tool: "task_update",
                    arguments: {
                      status: "done",
                      body: "Offline report one.",
                    },
                  },
                ],
              },
              { type: "reply", text: "Offline one done." },
            ],
          },
          {
            match: "finish offline watch two",
            actions: [
              {
                type: "mcp",
                calls: [
                  {
                    tool: "task_update",
                    arguments: {
                      status: "done",
                      body: "Offline report two.",
                    },
                  },
                ],
              },
              { type: "reply", text: "Offline two done." },
            ],
          },
          {
            match: "held first",
            actions: [
              {
                type: "mcp",
                calls: [
                  {
                    tool: "task_update",
                    arguments: {
                      status: "waiting",
                      body: "First held claimed.",
                    },
                  },
                ],
              },
              { type: "reply", text: "Held first done." },
            ],
          },
          {
            match: "second after receipt",
            actions: [
              {
                type: "mcp",
                calls: [
                  {
                    tool: "task_update",
                    arguments: {
                      status: "done",
                      body: "Second after receipt done.",
                    },
                  },
                ],
              },
              { type: "reply", text: "Second after receipt done." },
            ],
          },
          {
            match: "queued across same-name api rotation",
            actions: [
              {
                type: "mcp",
                calls: [
                  {
                    tool: "task_update",
                    arguments: {
                      status: "done",
                      body: "Rotation entry delivered.",
                    },
                  },
                ],
              },
              { type: "reply", text: "Rotation entry delivered." },
            ],
          },
        ],
      },
    },
    hub: {
      mock: {
        prompts: [
          {
            match: "create two remote children",
            actions: [
              {
                type: "mcp",
                calls: [
                  {
                    tool: "task_create",
                    arguments: {
                      title: "Child One",
                      agent: "mock",
                      host: "owner",
                    },
                  },
                  {
                    tool: "task_create",
                    arguments: {
                      title: "Child Two",
                      agent: "mock",
                      host: "owner",
                    },
                  },
                ],
              },
              { type: "reply", text: "Created two remote children." },
            ],
          },
          {
            match: "send while post down",
            actions: [
              {
                type: "mcp",
                calls: [
                  {
                    tool: "task_send",
                    arguments: {
                      target: "$task:Child One",
                      body: "queued while post down",
                    },
                  },
                ],
              },
              { type: "reply", text: "Queued while post down." },
            ],
          },
          {
            match: "send drop 202",
            actions: [
              {
                type: "mcp",
                calls: [
                  {
                    tool: "task_send",
                    arguments: {
                      target: "$task:Child One",
                      body: "drop first 202",
                    },
                  },
                ],
              },
              { type: "reply", text: "Sent drop 202." },
            ],
          },
          {
            match: "send held first",
            actions: [
              {
                type: "mcp",
                calls: [
                  {
                    tool: "task_send",
                    arguments: {
                      target: "$task:Child One",
                      body: "held first",
                    },
                  },
                ],
              },
              { type: "reply", text: "Queued first." },
            ],
          },
          {
            match: "send second after receipt",
            actions: [
              {
                type: "mcp",
                calls: [
                  {
                    tool: "task_send",
                    arguments: {
                      target: "$task:Child One",
                      body: "second after receipt",
                    },
                  },
                ],
              },
              { type: "reply", text: "Queued second." },
            ],
          },
          {
            match: "wait with remote child",
            actions: [
              {
                type: "mcp",
                calls: [
                  {
                    tool: "task_update",
                    arguments: {
                      status: "waiting",
                      body: "Waiting for remote child.",
                    },
                  },
                ],
              },
              { type: "reply", text: "Waiting with remote child." },
            ],
          },
          {
            match: "queue across rotation",
            actions: [
              {
                type: "mcp",
                calls: [
                  {
                    tool: "task_send",
                    arguments: {
                      target: "$task:Child One",
                      body: "queued across same-name api rotation",
                    },
                  },
                ],
              },
              { type: "reply", text: "Rotation entry queued." },
            ],
          },
          {
            match: "Task status: done",
            actions: [{ type: "reply", text: "Report received." }],
          },
        ],
      },
      extraConfig: (instances) => [
        "[hosts.owner]",
        `url = ${JSON.stringify(instances.hub.forwarders.link)}`,
        `token = ${JSON.stringify(`!cat ${hostTokenPath(instances)}`)}`,
      ],
    },
  },
  async setup(context) {
    const provisioned = await provisionHostToken(context, { scope: "api" });
    const bootstrapped = await context
      .instance("hub")
      .rest("POST", "/api/v1/tasks/bootstrap");
    const body = bootstrapped.body as JsonObject;
    if (typeof body.id !== "string") {
      throw new Error(`hub bootstrap failed: ${JSON.stringify(bootstrapped)}`);
    }
    return {
      parentId: body.id,
      ownerDb: join(context.instances.owner.root, "data", "webagent.db"),
      hubDb: join(context.instances.hub.root, "data", "webagent.db"),
      ownerAuth: join(context.instances.owner.root, "data", "auth.json"),
      hubAuth: join(context.instances.hub.root, "data", "auth.json"),
      tokenPath: provisioned.tokenPath,
    };
  },
  steps(_client, state) {
    return [
      {
        name: "create-two-remote-children",
        action: (client) =>
          client
            .instance("hub")
            .rest("POST", `/api/v1/tasks/${state.parentId}/prompt`, {
              text: "create two remote children",
            }),
      },
      {
        name: "post-disconnect-queues-and-recovers-once",
        projectSse: (instanceName, sse) => {
          if (instanceName !== "owner") return sse;
          const childOneId = readTaskId(state.ownerDb, "Child One");
          const expectedReportRows = readRows(
            state.ownerDb,
            `SELECT id FROM messages WHERE body LIKE '%Handled after post reconnect.%'`,
          ) as Array<{ id: string }>;
          assert.equal(expectedReportRows.length, 1);
          const expectedMessageId = expectedReportRows[0].id;
          const projected: Array<{ taskId: string; events: Json[] }> = [];
          for (const group of sse) {
            if (group.taskId !== childOneId) {
              projected.push(group);
              continue;
            }
            const receipts: Json[] = [];
            const otherEvents: Json[] = [];
            for (const event of group.events) {
              if (
                event &&
                typeof event === "object" &&
                !Array.isArray(event) &&
                event.type === "collaboration_delivery" &&
                event.messageId === expectedMessageId
              ) {
                receipts.push(event);
              } else {
                otherEvents.push(event);
              }
            }
            // Child One's report receipt arrives on the link-ack path
            // independently of Child One's own ACP turn wrap-up (state_patch);
            // assert and project the receipt separately while keeping all other
            // SSE frames in their exact arrival order.
            assert.equal(receipts.length, 1);
            assert.equal((receipts[0] as JsonObject).status, "delivered");
            assert.equal(
              (receipts[0] as JsonObject).messageId,
              expectedMessageId,
            );
            projected.push({ taskId: group.taskId, events: otherEvents });
            projected.push({
              taskId: `${group.taskId}#report_receipt`,
              events: receipts,
            });
          }
          return projected;
        },
        action: async (client) => {
          const link = client.forwarder("link");
          link.disconnect("post");
          await client
            .instance("hub")
            .rest("POST", `/api/v1/tasks/${state.parentId}/prompt`, {
              text: "send while post down",
            });
          await waitForRows(
            state.hubDb,
            `SELECT 1 FROM events
             WHERE task_id = '${state.parentId}' AND type = 'prompt_done'
               AND seq > (SELECT MAX(seq) FROM events
                          WHERE task_id = '${state.parentId}'
                            AND data LIKE '%Queued while post down.%')`,
          );
          const whileDown = {
            hubOutbox: await waitForRows(
              state.hubDb,
              `SELECT category FROM outbox
               WHERE remote_role = 'child' AND data_json LIKE '%queued while post down%'`,
            ),
            ownerMessages: readRows(
              state.ownerDb,
              `SELECT COUNT(*) AS count FROM messages WHERE body = 'queued while post down'`,
            ),
          };
          link.connect("post");
          await waitForRows(
            state.hubDb,
            `SELECT d.status FROM deliveries d
             JOIN messages m ON m.id = d.message_id
             WHERE m.body = 'queued while post down' AND d.status = 'delivered'`,
          );
          await waitForRows(
            state.ownerDb,
            `SELECT d.status FROM deliveries d
             JOIN messages m ON m.id = d.message_id
             WHERE m.body LIKE '%Handled after post reconnect.%' AND d.status = 'delivered'`,
          );
          await waitForRows(
            state.hubDb,
            `SELECT 1 FROM events
             WHERE task_id = '${state.parentId}' AND type = 'prompt_done'
               AND seq > (SELECT MAX(seq) FROM events
                          WHERE task_id = '${state.parentId}'
                            AND data LIKE '%Handled after post reconnect.%')`,
          );
          await waitSettled(state);
          return {
            whileDown,
            ownerCount: readRows(
              state.ownerDb,
              `SELECT COUNT(*) AS count FROM messages WHERE body = 'queued while post down'`,
            ),
          };
        },
      },
      {
        name: "dropped-202-retries-idempotently",
        action: async (client) => {
          const link = client.forwarder("link");
          link.disconnect("watch");
          await waitForHost(client, "hub", "owner", "unreachable");
          link.dropNextResponse("post");
          await client
            .instance("hub")
            .rest("POST", `/api/v1/tasks/${state.parentId}/prompt`, {
              text: "send drop 202",
            });
          // Wait until hub's push cursor advances past the retried entry.
          const entry = (await waitForRows(
            state.hubDb,
            `SELECT pos FROM outbox
             WHERE remote_role = 'child' AND data_json LIKE '%drop first 202%'`,
          )) as Array<{ pos: number }>;
          await waitForRows(
            state.hubDb,
            `SELECT pushed_pos FROM outbox_cursors
             WHERE remote_role = 'child' AND remote_host = 'owner'
               AND pushed_pos >= ${entry[0].pos}`,
          );
          const ownerCount = readRows(
            state.ownerDb,
            `SELECT COUNT(*) AS count FROM messages WHERE body = 'drop first 202'`,
          );
          link.connect("watch");
          await waitForHost(client, "hub", "owner", "connected");
          await waitForRows(
            state.hubDb,
            `SELECT 1 FROM events
             WHERE task_id = '${state.parentId}' AND type = 'prompt_done'
               AND seq > (SELECT MAX(seq) FROM events
                          WHERE task_id = '${state.parentId}'
                            AND data LIKE '%Handled after dropped 202.%')`,
          );
          await waitForRows(
            state.ownerDb,
            `SELECT 1 FROM events
             WHERE task_id = '${readTaskId(state.ownerDb, "Child One")}' AND type = 'prompt_done'
               AND seq > (SELECT MAX(seq) FROM events
                          WHERE task_id = '${readTaskId(state.ownerDb, "Child One")}'
                            AND data LIKE '%Handled after dropped 202.%')`,
          );
          await waitSettled(state);
          return { ownerCount };
        },
      },
      {
        name: "watch-disconnect-delivers-two-reports-in-order",
        action: async (client) => {
          const link = client.forwarder("link");
          const childOne = readTaskId(state.ownerDb, "Child One");
          const childTwo = readTaskId(state.ownerDb, "Child Two");
          link.disconnect("watch");
          await waitForHost(client, "hub", "owner", "unreachable");
          await client
            .instance("owner")
            .rest("POST", `/api/v1/tasks/${childOne}/prompt`, {
              text: "finish offline watch one",
            });
          await waitForRows(
            state.ownerDb,
            `SELECT 1 FROM events
             WHERE task_id = '${childOne}' AND type = 'prompt_done'
               AND seq > (SELECT MAX(seq) FROM events
                          WHERE task_id = '${childOne}'
                            AND data LIKE '%Offline report one.%')`,
          );
          await client
            .instance("owner")
            .rest("POST", `/api/v1/tasks/${childTwo}/prompt`, {
              text: "finish offline watch two",
            });
          await waitForRows(
            state.ownerDb,
            `SELECT 1 FROM events
             WHERE task_id = '${childTwo}' AND type = 'prompt_done'
               AND seq > (SELECT MAX(seq) FROM events
                          WHERE task_id = '${childTwo}'
                            AND data LIKE '%Offline report two.%')`,
          );
          link.connect("watch");
          await waitForHost(client, "hub", "owner", "connected");
          await waitForRows(
            state.hubDb,
            `SELECT 1 FROM events
             WHERE task_id = '${state.parentId}' AND type = 'prompt_done'
               AND seq > (SELECT MAX(seq) FROM events
                          WHERE task_id = '${state.parentId}'
                            AND data LIKE '%Offline report two.%')`,
          );
          await waitSettled(state);
          const ordered = readRows(
            state.hubDb,
            `SELECT m.body FROM messages m
             JOIN deliveries d ON d.message_id = m.id
             WHERE d.source_remote_role = 'child'
               AND (m.body LIKE '%Offline report one.%' OR m.body LIKE '%Offline report two.%')
             ORDER BY d.rowid`,
          );
          return { ordered };
        },
      },
      {
        name: "receipt-before-202-unblocks-next-entry",
        action: async (client) => {
          const link = client.forwarder("link");
          const held = link.holdNextResponse("post");
          await client
            .instance("hub")
            .rest("POST", `/api/v1/tasks/${state.parentId}/prompt`, {
              text: "send held first",
            });
          await held;
          // While the first POST response is still held, owner claims the first
          // entry and sends its receipt over watch, advancing hub's pushed_pos.
          await waitForRows(
            state.ownerDb,
            `SELECT 1 FROM events
             WHERE task_id = '${readTaskId(state.ownerDb, "Child One")}' AND type = 'prompt_done'
               AND seq > (SELECT MAX(seq) FROM events
                          WHERE task_id = '${readTaskId(state.ownerDb, "Child One")}'
                            AND data LIKE '%First held claimed.%')`,
          );
          await waitForRows(
            state.hubDb,
            `SELECT d.status FROM deliveries d
             JOIN messages m ON m.id = d.message_id
             WHERE m.body = 'held first' AND d.status = 'delivered'`,
          );
          await waitForRows(
            state.hubDb,
            `SELECT 1 FROM events
             WHERE task_id = '${state.parentId}' AND type = 'prompt_done'
               AND seq > (SELECT MAX(seq) FROM events
                          WHERE task_id = '${state.parentId}'
                            AND data LIKE '%Queued first.%')`,
          );
          // Now send the second entry while the first 202 is still held.
          await client
            .instance("hub")
            .rest("POST", `/api/v1/tasks/${state.parentId}/prompt`, {
              text: "send second after receipt",
            });
          const secondArrivedBeforeRelease = await waitForRows(
            state.ownerDb,
            `SELECT id FROM messages
             WHERE body = 'second after receipt'`,
          );
          link.release("post");
          await waitForRows(
            state.hubDb,
            `SELECT 1 FROM events
             WHERE task_id = '${state.parentId}' AND type = 'prompt_done'
               AND seq > (SELECT MAX(seq) FROM events
                          WHERE task_id = '${state.parentId}'
                            AND data LIKE '%Second after receipt done.%')`,
          );
          await waitSettled(state);
          return { secondArrivedBeforeRelease };
        },
      },
      {
        name: "e3-waiting-with-remote-child-suppresses-no-wake-note",
        action: async (client) => {
          const link = client.forwarder("link");
          link.disconnect("watch");
          await waitForHost(client, "hub", "owner", "unreachable");
          const response = await client
            .instance("hub")
            .rest("POST", `/api/v1/tasks/${state.parentId}/prompt`, {
              text: "wait with remote child",
            });
          link.connect("watch");
          await waitForHost(client, "hub", "owner", "connected");
          return { status: response.status };
        },
      },
      {
        name: "same-name-api-rotation-resumes-persisted-link-head-once [behavior proof]",
        ignoreSql: true,
        action: async (client) => {
          const link = client.forwarder("link");
          const childId = (
            readRows(
              state.hubDb,
              `SELECT remote_task_id FROM remote_tasks
               WHERE remote_role = 'child' AND remote_host = 'owner'
               ORDER BY rowid LIMIT 1`,
            ) as Array<{ remote_task_id: string }>
          )[0]?.remote_task_id;
          if (!childId) throw new Error("remote child missing for rotation");
          link.disconnect("post");
          link.disconnect("watch");
          const queued = await client
            .instance("hub")
            .rest("POST", `/api/v1/tasks/${state.parentId}/prompt`, {
              text: "queue across rotation",
            });
          if (queued.status !== 202) {
            throw new Error(
              `rotation link queue request failed: ${JSON.stringify(queued)}`,
            );
          }
          await waitForRows(
            state.hubDb,
            `SELECT 1 FROM events
             WHERE task_id = '${state.parentId}' AND type = 'prompt_done'
               AND seq > (SELECT MAX(seq) FROM events
                          WHERE task_id = '${state.parentId}'
                            AND data LIKE '%Rotation entry queued.%')`,
          );
          const entry = (
            (await waitForRows(
              state.hubDb,
              `SELECT pos, entry_id FROM outbox
               WHERE remote_role = 'child'
                 AND data_json LIKE '%queued across same-name api rotation%'`,
            )) as Array<{ pos: number; entry_id: string }>
          )[0];
          const entryPos = entry.pos;
          const cursorBefore = (
            readRows(
              state.hubDb,
              `SELECT COALESCE((SELECT pushed_pos FROM outbox_cursors
                                WHERE remote_role = 'child' AND remote_host = 'owner'), 0) AS pos`,
            ) as Array<{ pos: number }>
          )[0].pos;
          assert.ok(
            cursorBefore < entryPos,
            "the persisted entry must still be ahead of the original cursor",
          );
          const ownerBeforeRestart = readRows(
            state.ownerDb,
            `SELECT COUNT(*) AS count FROM deliveries
             WHERE source_entry_id = '${entry.entry_id}'`,
          ) as Array<{ count: number }>;
          assert.equal(
            ownerBeforeRestart[0]?.count,
            0,
            "the owner must not receive the entry before restart",
          );
          const revoked = await client
            .instance("owner")
            .rest("DELETE", "/api/v1/tokens/hub-connection");
          if (revoked.status !== 204) {
            throw new Error(
              `same-name credential revoke failed: ${JSON.stringify(revoked)}`,
            );
          }
          const rotated = await client
            .instance("owner")
            .rest("POST", "/api/v1/tokens", {
              name: "hub-connection",
              scope: "api",
            });
          const rotatedBody = rotated.body as JsonObject;
          if (rotated.status !== 201 || typeof rotatedBody.token !== "string") {
            throw new Error(
              `same-name credential issue failed: ${JSON.stringify(rotated)}`,
            );
          }
          writeFileSync(state.tokenPath, rotatedBody.token);
          const attemptsBeforeRestart = link.attemptedEntryIds("post").length;
          await client.restart("hub");
          link.connect("post");
          await waitForRows(
            state.hubDb,
            `SELECT 1 FROM outbox_cursors
             WHERE remote_role = 'child' AND remote_host = 'owner'
               AND pushed_pos >= ${entryPos}`,
          );
          const ownerCount = await waitForRows(
            state.ownerDb,
            `SELECT COUNT(*) AS count FROM deliveries
             WHERE source_entry_id = '${entry.entry_id}' HAVING COUNT(*) = 1`,
          );
          link.connect("watch");
          await waitForHost(client, "hub", "owner", "connected");
          // The child answers the resumed entry with a report that travels
          // back over watch; wait until the hub has delivered it and the root
          // turn has finished, so the observed end state does not depend on
          // whether that report had arrived yet.
          await waitForRows(
            state.hubDb,
            `SELECT 1 FROM events
             WHERE task_id = '${state.parentId}' AND type = 'prompt_done'
               AND seq > (SELECT MAX(seq) FROM events
                          WHERE task_id = '${state.parentId}'
                            AND type = 'collaboration_prompt'
                            AND data LIKE '%Rotation entry delivered.%')`,
          );
          await waitSettled(state);
          const cursorAfter = (
            readRows(
              state.hubDb,
              `SELECT pushed_pos AS pos FROM outbox_cursors
               WHERE remote_role = 'child' AND remote_host = 'owner'`,
            ) as Array<{ pos: number }>
          )[0].pos;
          const newAttempts = link
            .attemptedEntryIds("post")
            .slice(attemptsBeforeRestart);
          const staleEntryIds = (
            readRows(
              state.hubDb,
              `SELECT entry_id FROM outbox
               WHERE remote_role = 'child' AND remote_host = 'owner'
                 AND pos <= ${cursorBefore}`,
            ) as Array<{ entry_id: string }>
          ).map((row) => row.entry_id);
          assert.equal(
            newAttempts.filter((id) => id === entry.entry_id).length,
            1,
            "the pending entry must be sent exactly once after restart",
          );
          assert.equal(
            newAttempts.some((id) => staleEntryIds.includes(id)),
            false,
            "restart must resume after the original pushed cursor",
          );
          assert.ok(
            cursorAfter >= entryPos,
            "cursor must advance past the resumed entry",
          );
          const scopes = {
            owner: (
              JSON.parse(readFileSync(state.ownerAuth, "utf8")) as {
                tokens: Array<{ scope: string }>;
              }
            ).tokens.filter((token) => token.scope === "host").length,
            hub: (
              JSON.parse(readFileSync(state.hubAuth, "utf8")) as {
                tokens: Array<{ scope: string }>;
              }
            ).tokens.filter((token) => token.scope === "host").length,
          };
          return {
            queuedStatus: queued.status,
            entryPos,
            cursorBefore,
            cursorAfter,
            newAttempts,
            ownerCount,
            hostScopes: scopes,
          };
        },
      },
    ];
  },
});
