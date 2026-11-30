import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { CapabilityStore } from "../src/mcp/index.ts";
import {
  buildMcpServerEntry,
  createMcpEndpoint,
  MCP_SERVER_INSTRUCTIONS,
  MCP_SERVER_NAME,
} from "../src/mcp/index.ts";

// Description text of a registered Task tool, or "" when the tool is absent.
// Keeps the tools/list description assertions free of optional chaining so the
// large test body stays inside the configured complexity budget.
function toolDescription(
  tools: Array<{ name: string; description?: string }>,
  name: string,
): string {
  return tools.find((tool) => tool.name === name)?.description ?? "";
}

function paramDescription(
  tools: Array<{
    name: string;
    inputSchema?: { properties?: Record<string, unknown> };
  }>,
  toolName: string,
  param: string,
): string {
  const properties = tools.find((tool) => tool.name === toolName)?.inputSchema
    ?.properties as Record<string, { description?: string }> | undefined;
  return properties?.[param]?.description ?? "";
}

function toolHasProperty(
  tools: Array<{
    name: string;
    inputSchema?: { properties?: Record<string, unknown> };
  }>,
  toolName: string,
  property: string,
): boolean {
  const tool = tools.find((candidate) => candidate.name === toolName);
  return tool?.inputSchema?.properties?.[property] !== undefined;
}

/** Max length of a nullable input variant, or undefined when it declares none. */
function nullableVariantMaxLength(
  tools: Array<{
    name: string;
    inputSchema?: {
      properties?: Record<
        string,
        { anyOf?: Array<{ type?: string; maxLength?: number }> }
      >;
    };
  }>,
  toolName: string,
  property: string,
): number | undefined {
  const variants =
    tools.find((tool) => tool.name === toolName)?.inputSchema?.properties?.[
      property
    ]?.anyOf ?? [];
  return variants.find((variant) => variant.maxLength !== undefined)?.maxLength;
}

/** `required` list of a registered tool, or [] when the tool declares none. */
function toolRequired(
  tools: Array<{ name: string; inputSchema?: { required?: string[] } }>,
  toolName: string,
): string[] {
  const required = tools.find((tool) => tool.name === toolName)?.inputSchema
    ?.required;
  return required === undefined ? [] : [...required];
}

/** Whether a property accepts an explicit `null` in addition to its type. */
function toolHasNullableVariant(
  tools: Array<{
    name: string;
    inputSchema?: {
      properties?: Record<string, { anyOf?: Array<{ type?: string }> }>;
    };
  }>,
  toolName: string,
  property: string,
): boolean {
  const variants =
    tools.find((tool) => tool.name === toolName)?.inputSchema?.properties?.[
      property
    ]?.anyOf ?? [];
  return variants.some((variant) => variant.type === "null");
}

/**
 * Paths inside a JSON Schema that use array-form `items` or `prefixItems`.
 *
 * Both are valid JSON Schema, but they sit outside the OpenAI function-calling
 * subset, and providers behind that interface (Xiaomi MiMo, Moonshot) reject
 * the entire request with a 400 instead of ignoring the field.
 */
function arrayFormItemPaths(schema: unknown, path: string): string[] {
  if (Array.isArray(schema)) {
    return schema.flatMap((entry, index) =>
      arrayFormItemPaths(entry, `${path}[${index}]`),
    );
  }
  if (typeof schema !== "object" || schema === null) return [];
  const record = schema as Record<string, unknown>;
  const found =
    Array.isArray(record.items) || record.prefixItems !== undefined
      ? [path]
      : [];
  for (const [key, value] of Object.entries(record)) {
    found.push(...arrayFormItemPaths(value, `${path}.${key}`));
  }
  return found;
}

// --- CapabilityStore ---

describe("CapabilityStore", () => {
  it("mints capability tokens with a mcp_ prefix that resolve back to the task", () => {
    const caps = new CapabilityStore();
    const token = caps.mint("web-1", "agent-a", 1);
    assert.match(token, /^mcp_/);
    assert.equal(caps.resolve(token)?.taskId, "web-1");
  });

  it("minting again for the same task invalidates the previous token", () => {
    const caps = new CapabilityStore();
    const first = caps.mint("web-1", "agent-a", 1);
    const second = caps.mint("web-1", "agent-a", 1);
    assert.notEqual(first, second);
    assert.equal(caps.resolve(first), null);
    assert.equal(caps.resolve(second)?.taskId, "web-1");
  });

  it("keeps the previous token valid while a replacement execution starts", () => {
    // The path a rotation actually takes: the replacement's token starts
    // initializing, the old execution's token keeps working, and only after the
    // binding commits is the replacement promoted and the old token dropped.
    const caps = new CapabilityStore();
    const first = caps.mint("web-1", "agent-a", 1);
    const replacement = caps.mintInitializing("web-1", "agent-a");

    assert.equal(caps.resolve(first)?.taskId, "web-1");
    assert.equal(caps.resolve(first)?.state, "active");
    assert.equal(caps.resolve(replacement)?.state, "initializing");
    assert.equal(caps.resolve(replacement)?.generation, null);

    caps.promote(replacement, 2);
    caps.revokeOtherTokens("web-1", replacement);
    assert.equal(caps.resolve(first), null);
    assert.equal(caps.resolve(replacement)?.taskId, "web-1");
    assert.equal(caps.resolve(replacement)?.state, "active");
    assert.equal(caps.resolve(replacement)?.generation, 2);
  });

  it("keeps the old token when a replacement never commits", () => {
    const caps = new CapabilityStore();
    const current = caps.mint("web-3", "agent-a", 1);
    const replacement = caps.mintInitializing("web-3", "agent-a");

    // The replacement failed, so only its own token is discarded.
    caps.revoke(replacement);
    assert.equal(caps.resolve(replacement), null);
    assert.equal(caps.resolve(current)?.taskId, "web-3");
    assert.equal(caps.resolve(current)?.state, "active");
  });

  it("revokes per task and fails closed for unknown tokens", () => {
    const caps = new CapabilityStore();
    const token = caps.mint("web-1", "agent-a", 1);
    caps.revokeByTask("web-1");
    assert.equal(caps.resolve(token), null);
    assert.equal(caps.resolve("mcp_nope"), null);
    assert.equal(caps.resolve(""), null);
  });

  it("revoking an unknown task is a no-op", () => {
    const caps = new CapabilityStore();
    caps.revokeByTask("never-minted");
    assert.doesNotThrow(() => {
      caps.revokeByTask("never-minted");
    });
  });

  it("clear drops every capability", () => {
    const caps = new CapabilityStore();
    const a = caps.mint("web-1", "agent-a", 1);
    const b = caps.mint("web-2", "agent-a", 1);
    caps.clear();
    assert.equal(caps.resolve(a), null);
    assert.equal(caps.resolve(b), null);
  });
});

describe("buildMcpServerEntry", () => {
  it("builds an HTTP ACP server entry with direct tools enabled", () => {
    assert.deepEqual(
      buildMcpServerEntry("mcp_test", "http://127.0.0.1:6800/"),
      {
        type: "http",
        name: MCP_SERVER_NAME,
        url: "http://127.0.0.1:6800/mcp",
        headers: [{ name: "Authorization", value: "Bearer mcp_test" }],
        _meta: { directTools: true },
      },
    );
  });
});

// --- createMcpEndpoint over real HTTP ---

describe("createMcpEndpoint", () => {
  let server: http.Server;
  let baseUrl: string;
  const live = new Set<string>();
  const caps = new CapabilityStore();
  const calls: Array<unknown> = [];
  const taskTools = {
    list: async (principal: { taskId: string }) => ({
      kind: "ok" as const,
      items: [
        {
          id: principal.taskId,
          title: "Current",
          relation: "self" as const,
          workflowStatus: "idle" as const,
          executionState: "idle" as const,
          lastAgentActivityAt: null,
          lastEventAt: "2026-01-01T00:00:00.000Z",
        },
      ],
    }),
    query: async (_principal: { taskId: string }, input: unknown) => {
      calls.push({ kind: "query", input });
      return {
        kind: "ok" as const,
        data: {
          taskId: "web-1",
          maxSeq: 0,
          rows: [],
        },
      };
    },
    read: async (_principal: { taskId: string }, input: unknown) => {
      calls.push({ kind: "read", input });
      return {
        kind: "ok" as const,
        data: { taskId: "web-1", rows: [] },
      };
    },
    cancel: async (...args: unknown[]) => {
      calls.push({ kind: "cancel", args });
      return {
        kind: "ok" as const,
        outcome: {
          accepted: true as const,
          taskId: "task-2",
          status: "idle" as const,
        },
      };
    },
    create: async (...args: unknown[]) => {
      calls.push({ kind: "create", args });
      return {
        kind: "ok" as const,
        result: {
          task: {
            id: "task-3",
            title: "task-3",
            agentId: "agent-a",
            cwd: "/tmp",
            model: null,
            thinking: null,
            parentId: "current",
            workflowStatus: "idle" as const,
            source: "agent",
          },
        },
      };
    },
    send: async (...args: unknown[]) => {
      calls.push({ kind: "send", args });
      return {
        kind: "ok" as const,
        data: {
          messageId: "message",
          targetTaskId: "child",
          targetLabel: "child",
          sourceLabel: "current",
        },
      };
    },
    update: async (...args: unknown[]) => {
      calls.push({ kind: "update", args });
      return { kind: "ok" as const };
    },
  };

  before(async () => {
    const handler = createMcpEndpoint({
      capabilities: caps,
      isTaskActive: (id) => live.has(id),
      taskTools,
    });
    server = http.createServer((req, res) => {
      void handler(req, res).then((handled) => {
        if (!handled) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "not found" }));
        }
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const { port } = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  after(async () => {
    caps.clear();
    await new Promise<void>((r) =>
      server.close(() => {
        r();
      }),
    );
  });

  function mcpPost(
    path: string,
    body: unknown,
    headers: Record<string, string> = {},
  ) {
    return fetch(`${baseUrl}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...headers,
      },
      body: JSON.stringify(body),
    });
  }

  function auth(token: string): Record<string, string> {
    return { Authorization: `Bearer ${token}` };
  }

  /** Whether the endpoint accepts this `task_query` search text (schema level). */
  async function searchTextAccepted(
    token: string,
    text: string,
  ): Promise<boolean> {
    const response = await mcpPost(
      "/mcp",
      {
        jsonrpc: "2.0",
        id: 40,
        method: "tools/call",
        params: { name: "task_query", arguments: { text } },
      },
      auth(token),
    );
    const body = (await response.json()) as {
      result?: { isError?: boolean };
      error?: unknown;
    };
    return body.result?.isError !== true && body.error === undefined;
  }

  it("leaves non-mcp paths for the router (returns false)", async () => {
    const handler = createMcpEndpoint({
      capabilities: caps,
      isTaskActive: (id) => live.has(id),
      taskTools,
    });
    const req = new http.IncomingMessage(null as never);
    const res = new http.ServerResponse(req);
    const handled = await handler(req, res);
    assert.equal(handled, false);
  });

  it("rejects GET with 405 (stateless has no SSE stream)", async () => {
    const res = await fetch(`${baseUrl}/mcp`, { method: "GET" });
    assert.equal(res.status, 405);
    const body = (await res.json()) as { error?: { code: number } };
    assert.equal(body.error?.code, -32000);
  });

  it("rejects POST without a capability with 401", async () => {
    const res = await mcpPost("/mcp", {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {},
    });
    assert.equal(res.status, 401);
  });

  it("rejects POST with an unknown or revoked capability with 401", async () => {
    const unknown = await mcpPost("/mcp", {}, auth("mcp_bogus"));
    assert.equal(unknown.status, 401);

    const token = caps.mint("web-1", "agent-a", 1);
    caps.revokeByTask("web-1");
    const revoked = await mcpPost("/mcp", {}, auth(token));
    assert.equal(revoked.status, 401);
  });

  it("rejects a valid capability for a task that is not live with 401", async () => {
    const token = caps.mint("web-ghost", "agent-a", 1);
    const res = await mcpPost("/mcp", {}, auth(token));
    assert.equal(res.status, 401);
  });

  // eslint-disable-next-line complexity -- one protocol matrix verifies all tool contracts together.
  it("serves the Task control-plane tools", async () => {
    const token = caps.mint("web-1", "agent-a", 1);
    live.add("web-1");

    const init = await mcpPost(
      "/mcp",
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "test", version: "1.0.0" },
        },
      },
      auth(token),
    );
    assert.equal(init.status, 200);
    const initBody = (await init.json()) as {
      result?: {
        serverInfo?: { name: string };
        instructions?: string;
      };
    };
    assert.equal(initBody.result?.serverInfo?.name, MCP_SERVER_NAME);
    const initResult = initBody.result;
    assert.ok(initResult);
    assert.equal(initResult.instructions, MCP_SERVER_INSTRUCTIONS);

    // notifications/initialized — fire and forget, must not error
    const notif = await mcpPost(
      "/mcp",
      {
        jsonrpc: "2.0",
        method: "notifications/initialized",
      },
      auth(token),
    );
    assert.equal(notif.status, 202);

    const list = await mcpPost(
      "/mcp",
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/list",
      },
      auth(token),
    );
    assert.equal(list.status, 200);
    const listBody = (await list.json()) as {
      result?: {
        tools?: Array<{
          name: string;
          description?: string;
          inputSchema?: {
            required?: string[];
            properties?: Record<
              string,
              { anyOf?: Array<{ type?: string; maxLength?: number }> }
            >;
          };
        }>;
      };
    };
    const tools = listBody.result?.tools ?? [];
    const names = tools.map((tool) => tool.name).sort();
    assert.deepEqual(names, [
      "agent_get",
      "agent_list",
      "host_list",
      "task_cancel",
      "task_create",
      "task_list",
      "task_query",
      "task_read",
      "task_send",
      "task_update",
    ]);
    const sendDescription = tools.find(
      (tool) => tool.name === "task_send",
    )?.description;
    assert.match(sendDescription ?? "", /next turn boundary/);
    const updateDescription =
      tools.find((tool) => tool.name === "task_update")?.description ?? "";
    assert.match(updateDescription, /Record a typed update/);
    assert.match(updateDescription, /`waiting` is only recorded/);
    assert.match(updateDescription, /not deleted or closed/);
    assert.match(
      paramDescription(tools, "task_update", "status"),
      /its own background work will wake it/,
    );
    // Mutation evidence: re-adding a correlation parameter flips this check.
    assert.equal(
      toolHasProperty(tools, "task_update", "obligationId"),
      false,
      "task_update must not expose a correlation parameter",
    );
    // Lock-in for the pre-existing MCP tool contract; not a red proof for the
    // derived-Root change because task_create never exposed arbitrary ids.
    assert.equal(
      toolHasProperty(tools, "task_create", "id"),
      false,
      "MCP callers cannot choose task ids",
    );
    assert.equal(toolHasProperty(tools, "task_create", "host"), false);
    assert.match(toolDescription(tools, "task_query"), /flat event index/);
    // Parameter meaning lives in the parameter description, not the tool text.
    assert.match(
      paramDescription(tools, "task_query", "text"),
      /ASCII case folding/,
    );
    // `task_list` reports state fields and the per-turn meaning of status.
    assert.match(toolDescription(tools, "task_list"), /workflowStatus/);
    assert.match(toolDescription(tools, "task_list"), /executionState/);
    assert.match(toolDescription(tools, "task_list"), /lastEventAt/);
    assert.match(toolDescription(tools, "task_list"), /lastAgentActivityAt/);
    assert.match(
      toolDescription(tools, "task_list"),
      /not a lifecycle terminal/,
    );
    const querySchema = tools.find(
      (tool) => tool.name === "task_query",
    )?.inputSchema;
    assert.deepEqual(querySchema?.required ?? [], []);
    for (const name of ["task_id", "text", "range"]) {
      assert.equal(toolHasNullableVariant(tools, "task_query", name), true);
    }
    // The search window only promises "the hit text contains the whole needle"
    // while the needle fits the 200-code-point budget, so pin the input limit
    // that keeps the promise reachable instead of leaving it to prose.
    assert.equal(
      nullableVariantMaxLength(tools, "task_query", "text"),
      128,
      "task_query.text must stay capped at 128 code points",
    );
    // Both history tools must be callable without naming a target: a Task that
    // has just woken from compact does not know its own id.
    assert.deepEqual(toolRequired(tools, "task_read"), ["seqs"]);
    assert.equal(toolHasNullableVariant(tools, "task_read", "task_id"), true);

    const call = await mcpPost(
      "/mcp",
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "task_list", arguments: {} },
      },
      auth(token),
    );
    assert.equal(call.status, 200);
    const callBody = (await call.json()) as {
      result?: {
        isError?: boolean;
        content?: Array<{ type: string; text: string }>;
      };
    };
    assert.notEqual(callBody.result?.isError, true);

    const query = await mcpPost(
      "/mcp",
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "task_query",
          arguments: {
            task_id: null,
            text: "history",
            range: [-2, -1],
          },
        },
      },
      auth(token),
    );
    assert.equal(query.status, 200);

    const read = await mcpPost(
      "/mcp",
      {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "task_read",
          arguments: { task_id: "web-1", seqs: [7] },
        },
      },
      auth(token),
    );
    assert.equal(read.status, 200);

    const readSelf = await mcpPost(
      "/mcp",
      {
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: {
          name: "task_read",
          arguments: { seqs: [7] },
        },
      },
      auth(token),
    );
    assert.equal(readSelf.status, 200);
    assert.notEqual(
      ((await readSelf.json()) as { result?: { isError?: boolean } }).result
        ?.isError,
      true,
    );

    const create = await mcpPost(
      "/mcp",
      {
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: {
          name: "task_create",
          arguments: {
            title: "child",
            cwd: null,
            model: "model-x",
            thinking: null,
          },
        },
      },
      auth(token),
    );
    assert.equal(create.status, 200);

    const combined = await mcpPost(
      "/mcp",
      {
        jsonrpc: "2.0",
        id: 61,
        method: "tools/call",
        params: {
          name: "task_create",
          arguments: { title: "invalid", agent: "pi@owner" },
        },
      },
      auth(token),
    );
    const combinedBody = (await combined.json()) as {
      result?: { isError?: boolean };
      error?: unknown;
    };
    assert.ok(combinedBody.result?.isError ?? combinedBody.error);

    const noHosts = await mcpPost(
      "/mcp",
      {
        jsonrpc: "2.0",
        id: 62,
        method: "tools/call",
        params: {
          name: "task_create",
          arguments: { title: "invalid-host", agent: "pi", host: "owner" },
        },
      },
      auth(token),
    );
    const noHostsBody = (await noHosts.json()) as {
      result?: { isError?: boolean };
      error?: unknown;
    };
    assert.ok(noHostsBody.result?.isError ?? noHostsBody.error);

    const cancel = await mcpPost(
      "/mcp",
      {
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: {
          name: "task_cancel",
          arguments: { target: "task-2", reason: "superseded" },
        },
      },
      auth(token),
    );
    assert.equal(cancel.status, 200);

    const send = await mcpPost(
      "/mcp",
      {
        jsonrpc: "2.0",
        id: 8,
        method: "tools/call",
        params: {
          name: "task_send",
          arguments: { target: "task-2", body: "hello" },
        },
      },
      auth(token),
    );
    assert.equal(send.status, 200);

    const update = await mcpPost(
      "/mcp",
      {
        jsonrpc: "2.0",
        id: 9,
        method: "tools/call",
        params: {
          name: "task_update",
          arguments: { status: "done", body: "finished" },
        },
      },
      auth(token),
    );
    assert.equal(update.status, 200);
    // Every host call carries the request's caller principal.
    for (const entry of calls) {
      const { kind, args } = entry as { kind: string; args?: unknown[] };
      if (!args) continue;
      if (kind === "create") {
        const caller = args[0] as {
          kind: string;
          taskId: string;
        };
        assert.equal(caller.kind, "agent");
        assert.equal(caller.taskId, "web-1");
        const input = args[1] as { opId?: unknown };
        assert.equal(typeof input.opId, "string");
        delete input.opId;
      } else if (kind === "cancel") {
        const command = args[0] as {
          kind: string;
          principal: { taskId: string };
        };
        assert.equal(command.kind, "agent");
        assert.equal(command.principal.taskId, "web-1");
      } else {
        assert.equal((args[0] as { taskId: string }).taskId, "web-1");
      }
    }
    // The principal is transport-level identity, not part of the operation's
    // own arguments, so the rest of each call is compared without it.
    const withoutPrincipal = calls.map((entry) => {
      const row = entry as { kind: string; args?: unknown[]; input?: unknown };
      return row.args
        ? {
            kind: row.kind,
            args:
              row.kind === "cancel"
                ? [
                    {
                      kind: "agent",
                      targetTaskId: (row.args[0] as { targetTaskId: string })
                        .targetTaskId,
                      reason: (row.args[0] as { reason: string }).reason,
                    },
                  ]
                : row.args.slice(1),
          }
        : row;
    });
    assert.deepEqual(withoutPrincipal, [
      {
        kind: "query",
        input: {
          taskId: undefined,
          text: "history",
          range: [-2, -1],
        },
      },
      { kind: "read", input: { taskId: "web-1", seqs: [7] } },
      { kind: "read", input: { taskId: undefined, seqs: [7] } },
      {
        kind: "create",
        args: [
          {
            title: "child",
            cwd: undefined,
            agentId: undefined,
            model: "model-x",
            thinking: undefined,
            parentId: "web-1",
            inheritFromTaskId: "web-1",
            source: "agent",
          },
        ],
      },
      {
        kind: "cancel",
        args: [
          {
            kind: "agent",
            targetTaskId: "task-2",
            reason: "superseded",
          },
        ],
      },
      { kind: "send", args: ["task-2", "hello"] },
      { kind: "update", args: ["done", "finished"] },
    ]);

    live.delete("web-1");
  });

  it("keeps every tool schema inside the OpenAI function-calling subset", async () => {
    const token = caps.mint("web-schema", "agent-a", 1);
    live.add("web-schema");
    const init = await mcpPost(
      "/mcp",
      {
        jsonrpc: "2.0",
        id: 29,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "test", version: "1.0.0" },
        },
      },
      auth(token),
    );
    assert.equal(init.status, 200);

    const list = await mcpPost(
      "/mcp",
      { jsonrpc: "2.0", id: 30, method: "tools/list" },
      auth(token),
    );
    assert.equal(list.status, 200);
    const body = (await list.json()) as {
      result?: { tools?: Array<{ name: string; inputSchema?: unknown }> };
    };
    const tools = body.result?.tools ?? [];
    assert.ok(tools.length > 0);
    for (const tool of tools) {
      // Mutation evidence: restoring `z.tuple([...])` for task_query.range
      // makes this fail with the offending path, which is why the schema uses
      // an object-form `items` with minItems/maxItems instead.
      assert.deepEqual(
        arrayFormItemPaths(tool.inputSchema, tool.name),
        [],
        `${tool.name} must not use array-form items/prefixItems`,
      );
    }
    live.delete("web-schema");
  });

  it("counts the search-text limit in code points, not UTF-16 units", async () => {
    const token = caps.mint("web-units", "agent-a", 1);
    live.add("web-units");
    // 128 astral code points is 256 UTF-16 units: allowed by the documented
    // code-point limit, so validation must not reject it, while 129 code
    // points of any width must be rejected.
    assert.equal(await searchTextAccepted(token, "😀".repeat(128)), true);
    assert.equal(await searchTextAccepted(token, "a".repeat(129)), false);
    live.delete("web-units");
  });
});
