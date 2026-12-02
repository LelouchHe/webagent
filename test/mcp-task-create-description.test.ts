import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { registerMcpTools } from "../src/mcp/index.ts";

async function listToolsFor(configuredHostIds: readonly string[]) {
  const server = new McpServer({ name: "test", version: "0.0.0" });
  registerMcpTools(
    server,
    {
      caller: {
        kind: "agent",
        taskId: "t-1",
        agentId: "alpha-agent",
        generation: 1,
      },
      initializing: false,
    },
    undefined,
    { configuredHostIds },
  );
  const client = new Client({ name: "test-client", version: "0.0.0" });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport),
  ]);
  try {
    const result = await client.listTools();
    return result.tools;
  } finally {
    await client.close();
    await server.close();
  }
}

describe("task_create schema and description", () => {
  it("omits the host parameter when no remote hosts are configured and embeds no names", async () => {
    const tools = await listToolsFor([]);
    const taskCreate = tools.find((t) => t.name === "task_create");
    assert.ok(taskCreate, "task_create tool must be registered");

    const description = taskCreate.description ?? "";
    assert.match(description, /agent_list/);
    assert.match(description, /agent_get/);
    assert.doesNotMatch(description, /alpha-agent/);
    assert.doesNotMatch(description, /configured:/i);

    const properties = (taskCreate.inputSchema.properties ?? {}) as Record<
      string,
      { description?: string }
    >;
    assert.equal(
      "host" in properties,
      false,
      "host parameter must be absent when no remote hosts are configured",
    );
  });

  it("includes the host parameter when remote hosts are configured without embedding host or agent names", async () => {
    const hostNames = ["alpha-host", "beta-host"];
    const tools = await listToolsFor(hostNames);
    const taskCreate = tools.find((t) => t.name === "task_create");
    assert.ok(taskCreate, "task_create tool must be registered");

    const description = taskCreate.description ?? "";
    assert.doesNotMatch(description, /alpha-agent/);
    for (const host of hostNames) {
      assert.equal(
        description.includes(host),
        false,
        `top-level description must not embed host name ${host}`,
      );
    }

    const properties = (taskCreate.inputSchema.properties ?? {}) as Record<
      string,
      { description?: string }
    >;
    assert.equal(
      "host" in properties,
      true,
      "host parameter must be present when remote hosts are configured",
    );

    const hostDesc = properties.host.description ?? "";
    assert.match(hostDesc, /host_list/);
    assert.match(hostDesc, /bare agent id/i);
    assert.match(hostDesc, /Omit or use null for local/);
    for (const host of hostNames) {
      assert.equal(
        hostDesc.includes(host),
        false,
        `host parameter description must not embed host name ${host}`,
      );
    }
  });
});
