import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerMcpTools } from "../src/mcp/index.ts";
import { MCP_SERVER_INSTRUCTIONS } from "../src/mcp/index.ts";

const ROOT = join(import.meta.dirname, "..");
const MCP_DOC = readFileSync(join(ROOT, "docs/task-mcp.md"), "utf-8");

type Fence = { info: string; content: string; line: number };

/**
 * Split a Markdown document into the headings and fenced blocks that sit
 * outside every other fence. Line numbers let a check scope itself to one
 * section, so a heading quoted inside an example, or an extra fence, can
 * neither shadow the real quote nor satisfy it on the quote's behalf.
 */
function scanMarkdown(markdown: string): {
  headings: Array<{ text: string; line: number }>;
  fences: Fence[];
} {
  const headings: Array<{ text: string; line: number }> = [];
  const fences: Fence[] = [];
  let open: { info: string; line: number; body: string[] } | null = null;
  markdown.split("\n").forEach((line, index) => {
    const fence = /^(`{3,})(.*)$/.exec(line);
    if (open) {
      if (fence?.[2].trim() === "") {
        fences.push({
          info: open.info,
          content: `${open.body.join("\n")}\n`,
          line: open.line,
        });
        open = null;
      } else {
        open.body.push(line);
      }
      return;
    }
    if (fence) open = { info: fence[2].trim(), line: index, body: [] };
    else if (/^#{2,3} /.test(line)) headings.push({ text: line, line: index });
  });
  return { headings, fences };
}

type RegisteredTool = {
  inputSchema: {
    properties?: Record<string, unknown>;
    required?: string[];
    def?: { shape?: Record<string, { description?: string }> };
  };
};

type RegisteredServer = {
  _registeredTools: Record<string, RegisteredTool>;
};

function registeredTools(
  configuredHostIds: readonly string[] = [],
): Record<string, RegisteredTool> {
  const server = new McpServer({ name: "doc-coverage", version: "0.0.0" });
  const host = {
    list: async () => ({ kind: "ok" as const, items: [] }),
    query: async () => ({
      kind: "ok" as const,
      data: {
        taskId: "current",
        maxSeq: 0,
        rows: [],
      },
    }),
    read: async () => ({
      kind: "ok" as const,
      data: { taskId: "current", rows: [] },
    }),
    cancel: async () => ({
      kind: "ok" as const,
      outcome: {
        accepted: true as const,
        taskId: "child",
        status: "idle" as const,
      },
    }),
    create: async () => ({
      kind: "ok" as const,
      result: {
        task: {
          id: "child",
          title: "child",
          agentId: "agent-a",
          cwd: "/tmp",
          model: null,
          thinking: null,
          parentId: "current",
          workflowStatus: "idle" as const,
          source: "agent",
        },
      },
    }),
    send: async () => ({
      kind: "ok" as const,
      data: {
        messageId: "message",
        targetTaskId: "child",
        targetLabel: "child",
        sourceLabel: "current",
      },
    }),
    update: async () => ({ kind: "ok" as const }),
  };
  registerMcpTools(
    server,
    {
      caller: {
        kind: "agent",
        taskId: "current",
        agentId: "agent-a",
        generation: 1,
      },
      initializing: false,
    },
    host,
    { configuredHostIds },
  );
  return (server as unknown as RegisteredServer)._registeredTools;
}

describe("task_create host schema", () => {
  it("omits host without configured hosts and exposes it with descriptions", () => {
    assert.equal(
      registeredTools()["task_create"].inputSchema.def?.shape?.host,
      undefined,
    );
    const withHosts = registeredTools(["owner", "mini"])["task_create"]
      .inputSchema.def?.shape?.host;
    assert.ok(withHosts);
    assert.match(withHosts.description ?? "", /host_list/);
    assert.doesNotMatch(withHosts.description ?? "", /\bowner\b|\bmini\b/);
  });
});

function documentedToolNames(): string[] {
  const toolsStart = MCP_DOC.indexOf("\n## Tools");
  const nextTopHeading = MCP_DOC.indexOf("\n## ", toolsStart + 1);
  const section = MCP_DOC.slice(
    toolsStart,
    nextTopHeading < 0 ? MCP_DOC.length : nextTopHeading,
  );
  return [...section.matchAll(/^### `([^`]+)`$/gm)].map((match) => match[1]);
}

describe("MCP documentation coverage", () => {
  const tools = registeredTools();
  const toolNames = Object.keys(tools).sort();
  const docNames = documentedToolNames().sort();

  it("documents exactly the registered Task MCP tools", () => {
    assert.deepEqual(docNames, toolNames);
  });

  for (const name of toolNames) {
    it(`documents the input fields for ${name}`, () => {
      const properties = Object.keys(
        tools[name].inputSchema.properties ?? {},
      ).sort();
      const sectionStart = MCP_DOC.indexOf(`### \`${name}\``);
      const nextSection = MCP_DOC.indexOf("\n### ", sectionStart + 1);
      const section = MCP_DOC.slice(
        sectionStart,
        nextSection < 0 ? MCP_DOC.length : nextSection,
      );
      for (const property of properties) {
        assert.match(
          section,
          new RegExp(
            `\\b${property.replace(/[.*+?^${}()|[\\]\\]/g, "\\\\$&")}\\b`,
          ),
          `${name}.${property} is in the schema but missing from docs/task-mcp.md`,
        );
      }
    });
  }

  it("points to the advertised server instructions instead of copying them", () => {
    const { headings } = scanMarkdown(MCP_DOC);
    const heading = headings.find(
      (item) => item.text === "## Server instructions",
    );
    assert.ok(heading, "docs/task-mcp.md must document the instructions");
    assert.match(MCP_DOC, /`MCP_SERVER_INSTRUCTIONS`/);
    assert.match(MCP_DOC, /\(\.\.\/src\/mcp\/server\.ts\)/);
    assert.ok(MCP_SERVER_INSTRUCTIONS.length > 0);
    assert.equal(
      MCP_DOC.includes(MCP_SERVER_INSTRUCTIONS.split("\n")[0]),
      false,
      "the doc must not copy the instruction text",
    );
  });
});
