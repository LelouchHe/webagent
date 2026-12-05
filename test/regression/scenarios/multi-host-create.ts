import Database from "better-sqlite3";
import { join } from "node:path";
import { scenario, type Json, type JsonObject } from "../types.ts";
import {
  EMPTY_MOCK,
  hubHostConfig,
  provisionHostToken,
  readHostToken,
  waitForHost,
  type ProvisionedHostToken,
} from "../multi-host.ts";

interface State {
  provisioned: ProvisionedHostToken;
  hubParentId: string;
  ownerDb: string;
  hubDb: string;
}

function readRows(dbPath: string, sql: string): Json {
  const db = new Database(dbPath, { readonly: true });
  try {
    return db.prepare(sql).all() as Json;
  } finally {
    db.close();
  }
}

export default scenario<State>({
  mock: EMPTY_MOCK,
  instances: {
    owner: {
      mock: EMPTY_MOCK,
      extraConfig: () => ["[agents.owner-only]", 'cmd = "false"'],
    },
    hub: {
      mock: {
        prompts: [
          {
            match: "create remote mcp",
            actions: [
              {
                type: "mcp",
                calls: [
                  {
                    tool: "task_create",
                    arguments: {
                      title: "MCP remote child",
                      agent: "owner-only",
                      host: "owner",
                    },
                  },
                ],
              },
              { type: "reply", text: "Remote MCP child created." },
            ],
          },
        ],
      },
      extraConfig: hubHostConfig,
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
      provisioned,
      hubParentId: body.id,
      ownerDb: join(context.instances.owner.root, "data", "webagent.db"),
      hubDb: join(context.instances.hub.root, "data", "webagent.db"),
    };
  },
  steps(_client, state) {
    return [
      {
        name: "api-token-accepts-external-parent",
        action: (client) =>
          client.instance("owner").rest("POST", "/api/v1/tasks", {
            agentId: "owner-only",
            parentId: "external-only-parent",
            title: "API external child",
          }),
      },
      {
        name: "api-token-keeps-root-default-and-cannot-relay",
        action: async (client) => {
          const responses = [];
          responses.push(
            await client.instance("owner").rest(
              "POST",
              "/api/v1/tasks",
              {
                agentId: "mock",
                title: "Missing parent",
              },
              readHostToken(state.provisioned),
            ),
          );
          responses.push(
            await client.instance("owner").rest(
              "POST",
              "/api/v1/tasks",
              {
                agentId: "owner-only",
                parentId: "   ",
                title: "Blank parent",
              },
              readHostToken(state.provisioned),
            ),
          );
          responses.push(
            await client.instance("owner").rest(
              "POST",
              "/api/v1/tasks",
              {
                agentId: "owner-only",
                parentId: 42,
                title: "Non-string parent",
              },
              readHostToken(state.provisioned),
            ),
          );
          responses.push(
            await client.instance("owner").rest(
              "POST",
              "/api/v1/tasks/external-parent/create?host=owner",
              {
                agentId: "owner-only",
                title: "Attempted relay",
              },
              readHostToken(state.provisioned),
            ),
          );
          responses.push(
            await client.instance("owner").rest(
              "POST",
              "/api/v1/tasks",
              {
                agentId: "mock",
                parentId: null,
                title: "Null parent",
              },
              readHostToken(state.provisioned),
            ),
          );
          return responses;
        },
      },
      {
        name: "initiator-rejects-malformed-targets-before-dispatch",
        action: (client) =>
          Promise.all([
            client
              .instance("hub")
              .rest("POST", `/api/v1/tasks/${state.hubParentId}/create`, {
                agentId: "@owner",
                title: "Missing agent",
              }),
            client
              .instance("hub")
              .rest("POST", `/api/v1/tasks/${state.hubParentId}/create`, {
                agentId: "owner-only@",
                title: "Missing host",
              }),
            client
              .instance("hub")
              .rest("POST", `/api/v1/tasks/${state.hubParentId}/create`, {
                agentId: "owner-only@@owner",
                title: "Extra separator",
              }),
          ]),
      },
      {
        name: "rest-creates-remote-task",
        action: (client) =>
          client
            .instance("hub")
            .rest(
              "POST",
              `/api/v1/tasks/${state.hubParentId}/create?host=owner`,
              {
                agentId: "owner-only",
                title: "REST remote child",
              },
            ),
      },
      {
        name: "mcp-creates-remote-task",
        action: (client) =>
          client
            .instance("hub")
            .rest("POST", `/api/v1/tasks/${state.hubParentId}/prompt`, {
              text: "create remote mcp",
            }),
      },
      {
        name: "links-survive-restarts",
        action: async (client) => {
          // Wait for each reconnect so both owner-side SSE accepts land inside
          // this step instead of racing the snapshot.
          await client.restart("owner", () =>
            waitForHost(client, "hub", "owner", "unreachable"),
          );
          await waitForHost(client, "hub", "owner", "connected");
          await client.restart("hub");
          await waitForHost(client, "hub", "owner", "connected");
          return {
            ownerTasks: readRows(
              state.ownerDb,
              `SELECT id, parent_id, source FROM tasks ORDER BY created_at, id`,
            ),
            hubTasks: readRows(
              state.hubDb,
              `SELECT id, parent_id, source FROM tasks ORDER BY created_at, id`,
            ),
            ownerLinks: readRows(
              state.ownerDb,
              `SELECT local_task_id, remote_task_id, remote_role, remote_host
               FROM remote_tasks ORDER BY local_task_id`,
            ),
            hubLinks: readRows(
              state.hubDb,
              `SELECT local_task_id, remote_task_id, remote_role, remote_host
               FROM remote_tasks ORDER BY local_task_id`,
            ),
            ownerBindings: readRows(
              state.ownerDb,
              `SELECT task_id, agent_key, agent_session_id
               FROM agent_sessions ORDER BY created_at, task_id`,
            ),
            ownerAnchors: readRows(
              state.ownerDb,
              `SELECT task_id, type, json_extract(data, '$.kind') AS kind
               FROM events WHERE type = 'system_message'
               ORDER BY task_id, seq`,
            ),
          };
        },
      },
    ];
  },
});
