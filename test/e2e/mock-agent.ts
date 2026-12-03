import {
  PROTOCOL_VERSION,
  agent,
  ndJsonStream,
  type AgentContext,
  type InitializeRequest,
  type InitializeResponse,
  type NewSessionRequest,
  type NewSessionResponse,
  type LoadSessionRequest,
  type LoadSessionResponse,
  type ResumeSessionRequest,
  type ResumeSessionResponse,
  type PromptRequest,
  type PromptResponse,
  type CancelNotification,
  type SetSessionConfigOptionRequest,
  type SetSessionConfigOptionResponse,
  type SessionConfigOption,
} from "@agentclientprotocol/sdk";
import { createHash, randomUUID } from "node:crypto";
import {
  appendFileSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Readable, Writable } from "node:stream";
import { deflateSync } from "node:zlib";
import type { McpServer, McpServerHttp } from "@agentclientprotocol/sdk";
import type {
  McpAction,
  MockBehavior,
  PromptBehavior,
} from "../regression/types.ts";

// Optional capability profile + call log for the resume-restore E2E spec.
//   node mock-agent.ts resume-only <calls.jsonl>
// The resume-only profile advertises `session.resume` instead of `loadSession`
// and rejects `session/load` loudly, so a client that still prefers load fails
// instead of silently passing through the unadvertised method.
const MOCK_PROFILE = process.argv[2] ?? "load";
// "-" means "record nothing": a configured agent's command line needs a
// placeholder when only later arguments are used.
const MOCK_CALLS_PATH = process.argv[3] === "-" ? undefined : process.argv[3];
const REGRESSION_BEHAVIOR_PATH = process.env.WEBAGENT_REGRESSION_BEHAVIOR_PATH;
const REGRESSION_CALLS_PATH = process.env.WEBAGENT_REGRESSION_CALLS_PATH;
const REGRESSION_BEHAVIOR: MockBehavior | null =
  REGRESSION_BEHAVIOR_PATH === undefined
    ? null
    : JSON.parse(readFileSync(REGRESSION_BEHAVIOR_PATH, "utf8"));
/**
 * Optional delay before a restored session reports its schema and commands.
 * A real CLI replays history on `session/load`, which can take seconds; tests
 * that assert "the read does not wait" need that latency to exist.
 */
const MOCK_LOAD_DELAY_MS = Number(process.argv[4] ?? 0);

function crc32(bytes: Buffer): number {
  let crc = 0xffff_ffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ (0xedb8_8320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffff_ffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBytes = Buffer.from(type, "ascii");
  const out = Buffer.alloc(data.length + 12);
  out.writeUInt32BE(data.length, 0);
  typeBytes.copy(out, 4);
  data.copy(out, 8);
  out.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])), out.length - 4);
  return out;
}

function largePng(width: number, height: number): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const scanline = Buffer.alloc(width * 3 + 1);
  const pixels = Buffer.alloc(scanline.length * height);
  for (let y = 0; y < height; y++) scanline.copy(pixels, y * scanline.length);
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(pixels)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}
/**
 * A slow restore also reports one schema entry and one command that only exist
 * after the load. A test can then tell "the client already knew this" from
 * "this arrived with the completed restore".
 */
/**
 * Optional delay before `session/new` answers. A real agent creates the session
 * through MCP setup and its own startup, so a materialization is observably
 * slow; tests about what a client sees *during* one need that latency to exist.
 */
const MOCK_NEW_DELAY_MS = Number(process.argv[5] ?? 0);
const WARM_ONLY_EXTRA = MOCK_LOAD_DELAY_MS > 0;
const RESUME_ONLY = MOCK_PROFILE === "resume-only";

function recordSessionCall(method: "load" | "resume", params: unknown): void {
  if (!MOCK_CALLS_PATH) return;
  appendFileSync(MOCK_CALLS_PATH, JSON.stringify({ method, params }) + "\n");
}

function recordRegression(entry: Record<string, unknown>): void {
  if (!REGRESSION_CALLS_PATH) return;
  appendFileSync(REGRESSION_CALLS_PATH, `${JSON.stringify(entry)}\n`);
}

async function regressionTimed<T>(
  label: string,
  promise: Promise<T>,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`regression mock timed out waiting for ${label}`));
        }, 10_000);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

type SessionState = {
  cwd: string;
  configOptions: SessionConfigOption[];
};

type PendingPrompt = {
  resolve: (resp: PromptResponse) => void;
};

const COLLABORATION_PARENT_PROMPT =
  "Delegate a focused review of the authentication flow.";
const COLLABORATION_CHILD_INSTRUCTION =
  "Review the authentication flow for access-control gaps. Summarize the highest-priority finding and hand the task back when finished.";
const COLLABORATION_DONE_SUMMARY =
  "Authentication review complete: session checks consistently enforce the requested access boundary; no high-priority gaps found.";
/** A real 1x1 PNG, sent as an inline agent image (base64, no file). */
const E2E_AGENT_IMAGE_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wn3mXQAAAAASUVORK5CYII=";

const SCREENSHOT_PROMPT_ALIASES = new Map([
  ["Update the server configuration for deployment.", "E2E_TOOL_EDIT"],
  ["Add the default configuration module.", "E2E_TOOL_CREATE"],
  ["Request approval before running the sensitive command.", "E2E_PERMISSION"],
]);

/**
 * Optional per-agent execution environment, so two configured agents run the
 * same stub binary but report *different* defaults: `key=value` pairs, comma
 * separated, e.g. `model=mock2-model,reasoning=high`.
 *
 * Each overridden value is placed after the first option. That way "the first
 * entry of the option list" is never this agent's default either, so a test can
 * distinguish this agent's own default from the list order and from the other
 * agent's values.
 */
const MOCK_VARIANT = new Map<string, string>(
  (process.argv[5] ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const separator = entry.indexOf("=");
      return separator === -1
        ? [entry, ""]
        : [entry.slice(0, separator), entry.slice(separator + 1)];
    }),
);

const VARIANT_KEYS: Record<string, string> = {
  model: "model",
  mode: "mode",
  reasoning_effort: "reasoning",
};

function applyVariant(options: SessionConfigOption[]): SessionConfigOption[] {
  if (MOCK_VARIANT.size === 0) return options;
  return options.map((option) => {
    const key = VARIANT_KEYS[option.id];
    const value = key ? MOCK_VARIANT.get(key) : undefined;
    if (!key || !value || option.type !== "select") return option;
    if (!option.options.every((choice) => !("options" in choice))) {
      // A grouped model list is a different surface; leave it alone.
      return option;
    }
    const choices = option.options as Array<{ value: string; name: string }>;
    const chosen = choices.find((choice) => choice.value === value) ?? {
      value,
      name: value,
    };
    const [first, ...rest] = choices;
    return {
      ...option,
      currentValue: value,
      options: [
        first,
        chosen,
        ...rest.filter((choice) => choice.value !== value),
      ],
    };
  });
}

function createConfigOptions(groupedModel = false): SessionConfigOption[] {
  return applyVariant(createBaseConfigOptions(groupedModel));
}

function createBaseConfigOptions(groupedModel = false): SessionConfigOption[] {
  const modelOneValue = JSON.stringify(["vendor-a", "model-one"]);
  const modelTwoValue = JSON.stringify(["vendor-a", "model-two"]);
  return [
    {
      type: "select",
      id: "model",
      name: "Model",
      category: "model",
      currentValue: groupedModel ? modelOneValue : "mock-model",
      options: groupedModel
        ? [
            {
              group: "vendor-a",
              name: "Vendor A",
              options: [
                {
                  value: modelOneValue,
                  name: "Model One",
                  description: "First choice",
                },
                { value: modelTwoValue, name: "Model Two", _meta: { rank: 2 } },
              ],
            },
          ]
        : [
            { value: "mock-model", name: "Mock Model" },
            { value: "mock-model-2", name: "Mock Model 2" },
          ],
    },
    {
      type: "select",
      id: "mode",
      name: "Mode",
      category: "mode",
      currentValue: "agent",
      options: [
        { value: "agent", name: "Agent" },
        { value: "chat#plan", name: "Plan" },
        { value: "chat#autopilot", name: "Autopilot" },
      ],
    },
    {
      type: "select",
      id: "reasoning_effort",
      name: "Reasoning",
      category: "thought_level",
      currentValue: "medium",
      options: [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
      ],
    },
  ];
}

class MockAgent {
  private sessions = new Map<string, SessionState>();
  private mcpServersBySession = new Map<string, McpServer[]>();
  private connection: AgentContext;
  private toolCallCounter = 0;
  private pendingPrompts = new Map<string, PendingPrompt>();
  private retryCancelAttempts = new Map<string, number>();
  private regressionFirstMcp: McpServer[] | null = null;
  private regressionLastCreatedTaskId: string | null = null;
  private regressionTaskIds = new Map<string, string>();
  private regressionRelations = new Map<string, Map<string, string>>();
  private regressionPromptSourceIds = new Map<string, string>();

  constructor(connection: AgentContext) {
    this.connection = connection;
  }

  private async runRegressionPrompt(
    params: PromptRequest,
    declared: PromptBehavior,
  ): Promise<PromptResponse> {
    const promptText = params.prompt
      .map((block) => (block.type === "text" ? block.text : ""))
      .join("\n");
    const sourceMatch = /\(task id ([^)\s]+)\):/.exec(promptText);
    if (sourceMatch) {
      this.regressionPromptSourceIds.set(params.sessionId, sourceMatch[1]);
    }
    for (const action of declared.actions) {
      if (action.type === "reply") {
        await regressionTimed(
          "session update",
          this.connection.notify("session/update", {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: action.text },
            },
          }),
        );
      } else if (action.type === "mcp") {
        const servers =
          action.capability === "first"
            ? (this.regressionFirstMcp ?? [])
            : (this.mcpServersBySession.get(params.sessionId) ?? []);
        await this.runRegressionMcp(
          params.sessionId,
          servers,
          action.calls,
          action.capability === "missing",
        );
      } else if (action.type === "permission") {
        const permission = await this.runPermissionStep(
          params.sessionId,
          action.title,
          action.command,
        );
        recordRegression({
          kind: "permission",
          sessionId: params.sessionId,
          title: action.title,
          command: action.command,
          outcome: permission.outcome,
        });
      } else if (action.type === "fail") {
        throw new Error(action.message);
      } else {
        recordRegression({
          kind: "wait",
          label: action.label,
          sessionId: params.sessionId,
        });
        await this.connection.notify("session/update", {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: `REGRESSION_WAIT: ${action.label}`,
            },
          },
        });
        return new Promise<PromptResponse>((resolve) => {
          this.pendingPrompts.set(params.sessionId, { resolve });
        });
      }
    }
    return { stopReason: "end_turn" };
  }

  private async runRegressionMcp(
    sessionId: string,
    servers: McpServer[],
    calls: McpAction[],
    omitAuthorization = false,
  ): Promise<void> {
    const candidate = servers.find(
      (server) => "url" in server && "headers" in server,
    );
    if (!candidate) throw new Error("No HTTP MCP server supplied by ACP");
    const entry = candidate as unknown as McpServerHttp;
    const authorization = entry.headers.find(
      (header) => header.name === "Authorization",
    )?.value;
    if (!authorization) throw new Error("No MCP capability supplied by ACP");
    const headers = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(omitAuthorization ? {} : { Authorization: authorization }),
    };
    const post = async (body: Record<string, unknown>) => {
      const response = await regressionTimed(
        "MCP request",
        fetch(entry.url, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
        }),
      );
      const text = await regressionTimed("MCP response", response.text());
      return {
        status: response.status,
        body: text ? (JSON.parse(text) as Record<string, unknown>) : null,
      };
    };
    const initialized = await post({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "regression-agent", version: "0.1.0" },
      },
    });
    recordRegression({
      kind: "mcp",
      method: "initialize",
      sessionId,
      status: initialized.status,
      result: initialized.body,
    });
    const ready = await post({
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });
    recordRegression({
      kind: "mcp",
      method: "notifications/initialized",
      sessionId,
      status: ready.status,
      result: ready.body,
    });
    for (const [index, call] of calls.entries()) {
      const args = this.replaceRegressionTask(sessionId, call.arguments ?? {});
      const response = await post({
        jsonrpc: "2.0",
        id: index + 2,
        method: "tools/call",
        params: { name: call.tool, arguments: args },
      });
      recordRegression({
        kind: "mcp",
        sessionId,
        tool: call.tool,
        arguments: args,
        status: response.status,
        result: response.body,
      });
      const result = response.body?.result as
        { content?: Array<{ text?: string }> } | undefined;
      const content = result?.content?.map((part) => part.text ?? "").join("");
      this.recordRegressionTaskResult(sessionId, call, args, content);
    }
  }

  private recordRegressionTaskResult(
    sessionId: string,
    call: McpAction,
    args: unknown,
    content: string | undefined,
  ): void {
    if (!content) return;
    try {
      const parsed = JSON.parse(content) as {
        taskId?: string;
        tasks?: Array<{ id?: string; title?: string; relation?: string }>;
      };
      if (call.tool === "task_create" && parsed.taskId) {
        this.regressionLastCreatedTaskId = parsed.taskId;
        const title =
          typeof args === "object" &&
          args !== null &&
          typeof (args as Record<string, unknown>).title === "string"
            ? (args as Record<string, string>).title
            : undefined;
        if (title) this.regressionTaskIds.set(title, parsed.taskId);
      }
      if (call.tool === "task_list") {
        const relations = new Map<string, string>();
        for (const task of parsed.tasks ?? []) {
          if (!task.id) continue;
          if (task.title) this.regressionTaskIds.set(task.title, task.id);
          if (task.relation) relations.set(task.relation, task.id);
        }
        this.regressionRelations.set(sessionId, relations);
      }
    } catch {
      // MCP tool errors remain observable and cannot populate aliases.
    }
  }

  private replaceRegressionTask(sessionId: string, value: unknown): unknown {
    if (value === "$lastCreatedTaskId") {
      return this.regressionLastCreatedTaskId;
    }
    if (value === "$currentTaskId" || value === "$selfTaskId") {
      return this.regressionRelations.get(sessionId)?.get("self") ?? null;
    }
    if (value === "$parentTaskId") {
      return this.regressionRelations.get(sessionId)?.get("parent") ?? null;
    }
    if (value === "$promptSourceTaskId") {
      return this.regressionPromptSourceIds.get(sessionId) ?? null;
    }
    if (typeof value === "string" && value.startsWith("$task:")) {
      return this.regressionTaskIds.get(value.slice("$task:".length)) ?? null;
    }
    if (Array.isArray(value)) {
      return value.map((item) => this.replaceRegressionTask(sessionId, item));
    }
    if (value && typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value).map(([key, item]) => [
          key,
          this.replaceRegressionTask(sessionId, item),
        ]),
      );
    }
    return value;
  }

  /** Emit a plan update and park the prompt (assert-from-far e2e fixture). */
  private runSlowPlanPrompt(sessionId: string): Promise<PromptResponse> {
    void this.connection.notify("session/update", {
      sessionId,
      update: {
        sessionUpdate: "plan",
        entries: [
          { content: "Waiting", priority: "medium", status: "pending" },
          { content: "Working", priority: "medium", status: "in_progress" },
          { content: "Finished", priority: "medium", status: "completed" },
        ],
      },
    });
    return new Promise<PromptResponse>((resolve) => {
      this.pendingPrompts.set(sessionId, { resolve });
    });
  }

  /** Park a prompt for later resolution (used by slow/cancel test branches). */
  private runPendingPrompt(
    sessionId: string,
    retryCancelAttempts: number,
  ): Promise<PromptResponse> {
    this.retryCancelAttempts.set(sessionId, retryCancelAttempts);
    return new Promise<PromptResponse>((resolve) => {
      this.pendingPrompts.set(sessionId, { resolve });
    });
  }

  private async runMcpTaskListPrompt(
    sessionId: string,
    mcpServers: McpServer[],
  ): Promise<PromptResponse> {
    const result = await this.runMcpTaskListRoundTrip(mcpServers);
    await this.connection.notify("session/update", {
      sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: result },
      },
    });
    return { stopReason: "end_turn" };
  }

  /**
   * Perform a real MCP round trip against the MCP server definitions
   * carried in ACP mcpServers: discover the http entry, initialize,
   * list tools, and call task_list with its capability header. Returns
   * a human-readable summary or the raw error for e2e assertions.
   */
  private async runMcpTaskListRoundTrip(
    mcpServers: McpServer[],
  ): Promise<string> {
    const httpCandidate = mcpServers.find((s) => "url" in s && "headers" in s);
    if (!httpCandidate) return "E2E_MCP_RESULT: no http mcp server provided";
    const entry = httpCandidate as unknown as McpServerHttp;
    const bearer = entry.headers.find((h) => h.name === "Authorization");
    if (!bearer) return "E2E_MCP_RESULT: missing Authorization header";
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: bearer.value,
    };
    try {
      const post = (body: unknown): Promise<any> =>
        fetch(entry.url, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
        }).then(async (res) => ({
          status: res.status,
          // 202 (notifications/initialized etc.) and 204 carry no body;
          // only parse JSON when there is content to read.
          body:
            res.status === 204 || res.status === 202 ? null : await res.json(),
        }));

      const init = await post({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "mock-agent", version: "0.1.0" },
        },
      });
      await post({ jsonrpc: "2.0", method: "notifications/initialized" });
      const list = await post({ jsonrpc: "2.0", id: 2, method: "tools/list" });
      const names = (list.body?.result?.tools ?? [])
        .map((t: { name: string }) => t.name)
        .sort();
      const call = await post({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "task_list", arguments: {} },
      });
      const content =
        call.body?.result?.content
          ?.map((c: { text?: string }) => c.text ?? "")
          .join("") ?? JSON.stringify(call.body);
      return `E2E_MCP_RESULT: ${init.status} tools=${names.join(",")} task_list=${content}`;
    } catch (error) {
      return `E2E_MCP_RESULT: error ${error instanceof Error ? error.message : String(error)}`;
    }
  }

  /**
   * Dispatch to a child on the second agent. The child receives the contract on
   * its own transport, completes it, and the typed account comes back here —
   * the full cross-agent collaboration loop in one browser step.
   */
  private async runMcpCrossAgentHandoffPrompt(
    sessionId: string,
    mcpServers: McpServer[],
  ): Promise<PromptResponse> {
    let text: string;
    try {
      const childTaskId = await this.runMcpTaskCreateAndSendRoundTrip(
        mcpServers,
        { title: "cross-agent-handoff", agent: "mock2" },
      );
      text = childTaskId
        ? "Dispatched the review to the second agent."
        : "E2E_MCP_CREATE_ERROR: task_create returned no task id";
    } catch (error) {
      text = `E2E_MCP_CREATE_ERROR: ${error instanceof Error ? error.message : String(error)}`;
    }
    await this.connection.notify("session/update", {
      sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text },
      },
    });
    return { stopReason: "end_turn" };
  }

  /**
   * Create a child on the second configured agent through the real MCP tool,
   * so the browser path exercises the same `agent` argument an agent uses.
   * A relative `.` cwd proves the child still resolves against this Task.
   */
  private async runMcpTaskCreateOnAgentPrompt(
    sessionId: string,
    mcpServers: McpServer[],
  ): Promise<PromptResponse> {
    const text = await this.runMcpCreateOnAgentRoundTrip(mcpServers);
    await this.connection.notify("session/update", {
      sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text },
      },
    });
    return { stopReason: "end_turn" };
  }

  private async runMcpCreateOnAgentRoundTrip(
    mcpServers: McpServer[],
  ): Promise<string> {
    const httpCandidate = mcpServers.find((s) => "url" in s && "headers" in s);
    if (!httpCandidate) return "E2E_MCP_CREATE_ERROR: no http mcp server";
    const entry = httpCandidate as unknown as McpServerHttp;
    const bearer = entry.headers.find((h) => h.name === "Authorization");
    if (!bearer) return "E2E_MCP_CREATE_ERROR: missing Authorization header";
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: bearer.value,
    };
    const post = (body: unknown): Promise<any> =>
      fetch(entry.url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      }).then(async (res) => ({
        status: res.status,
        body:
          res.status === 204 || res.status === 202 ? null : await res.json(),
      }));
    try {
      await post({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "mock-agent", version: "0.1.0" },
        },
      });
      await post({ jsonrpc: "2.0", method: "notifications/initialized" });
      const call = await post({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "task_create",
          arguments: {
            title: "cross-agent-child",
            cwd: ".",
            agent: "mock2",
          },
        },
      });
      const result = call.body?.result;
      const content =
        result?.content?.map((c: { text?: string }) => c.text ?? "").join("") ??
        JSON.stringify(call.body);
      if (result?.isError) return `E2E_MCP_CREATE_ERROR: ${content}`;
      const taskId = JSON.parse(content)?.taskId;
      if (typeof taskId !== "string") {
        return `E2E_MCP_CREATE_ERROR: unexpected ${content}`;
      }
      return `E2E_MCP_CREATE_RESULT: ${taskId}`;
    } catch (error) {
      return `E2E_MCP_CREATE_ERROR: ${error instanceof Error ? error.message : String(error)}`;
    }
  }

  /** Run the screenshot's realistic parent → child collaboration sequence. */
  private async runMcpTaskCollaborationPrompt(
    sessionId: string,
    mcpServers: McpServer[],
  ): Promise<PromptResponse> {
    try {
      const childTaskId =
        await this.runMcpTaskCreateAndSendRoundTrip(mcpServers);
      if (!childTaskId) throw new Error("task_create returned no task id");
      await this.connection.notify("session/update", {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text: "I've assigned a focused authentication review and will incorporate the findings when it returns.",
          },
        },
      });
    } catch {
      await this.connection.notify("session/update", {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text: "I couldn't delegate the authentication review.",
          },
        },
      });
    }
    return { stopReason: "end_turn" };
  }

  /** Complete the child-side lifecycle handoff after its assigned review. */
  private async runMcpTaskHandoffPrompt(
    mcpServers: McpServer[],
  ): Promise<PromptResponse> {
    try {
      await this.runMcpTaskUpdateRoundTrip(mcpServers);
    } catch {
      // The parent fixture waits for the recorded handoff, so a failed call is
      // intentionally silent instead of adding unrelated transcript noise.
    }
    return { stopReason: "end_turn" };
  }

  /** Initialize the injected MCP server, create a child, then dispatch it. */
  private async runMcpTaskCreateAndSendRoundTrip(
    mcpServers: McpServer[],
    options: { title?: string; agent?: string; instruction?: string } = {},
  ): Promise<string | null> {
    const httpCandidate = mcpServers.find((s) => "url" in s && "headers" in s);
    if (!httpCandidate) throw new Error("no http mcp server provided");
    const entry = httpCandidate as unknown as McpServerHttp;
    const bearer = entry.headers.find((h) => h.name === "Authorization");
    if (!bearer) throw new Error("missing Authorization header");
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: bearer.value,
    };
    const post = (body: unknown): Promise<any> =>
      fetch(entry.url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      }).then(async (res) => ({
        status: res.status,
        body:
          res.status === 204 || res.status === 202 ? null : await res.json(),
      }));
    const init = await post({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "mock-agent", version: "0.1.0" },
      },
    });
    if (init.status !== 200) throw new Error("MCP initialization failed");
    await post({ jsonrpc: "2.0", method: "notifications/initialized" });
    const created = await post({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "task_create",
        arguments: {
          title: options.title ?? "audit-auth-flow",
          ...(options.agent ? { agent: options.agent } : {}),
        },
      },
    });
    const text = created.body?.result?.content
      ?.map((content: { text?: string }) => content.text ?? "")
      .join("");
    const childTaskId = JSON.parse(text ?? "null")?.taskId;
    if (typeof childTaskId !== "string") return null;
    const sent = await post({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "task_send",
        arguments: {
          target: childTaskId,
          body: options.instruction ?? COLLABORATION_CHILD_INSTRUCTION,
        },
      },
    });
    if (sent.body?.error) throw new Error("task_send failed");
    return childTaskId;
  }

  /** Initialize the injected MCP server and submit the child completion. */
  private async runMcpTaskUpdateRoundTrip(
    mcpServers: McpServer[],
  ): Promise<void> {
    const httpCandidate = mcpServers.find((s) => "url" in s && "headers" in s);
    if (!httpCandidate) throw new Error("no http mcp server provided");
    const entry = httpCandidate as unknown as McpServerHttp;
    const bearer = entry.headers.find((h) => h.name === "Authorization");
    if (!bearer) throw new Error("missing Authorization header");
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: bearer.value,
    };
    const post = (body: unknown): Promise<any> =>
      fetch(entry.url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      }).then(async (res) => ({
        status: res.status,
        body:
          res.status === 204 || res.status === 202 ? null : await res.json(),
      }));
    const init = await post({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "mock-agent", version: "0.1.0" },
      },
    });
    if (init.status !== 200) throw new Error("MCP initialization failed");
    await post({ jsonrpc: "2.0", method: "notifications/initialized" });
    const updated = await post({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "task_update",
        arguments: { status: "done", body: COLLABORATION_DONE_SUMMARY },
      },
    });
    if (updated.body?.error) throw new Error("task_update failed");
  }

  private async advertiseCommands(
    sessionId: string,
    warmOnly = false,
  ): Promise<void> {
    await this.connection.notify("session/update", {
      sessionId,
      update: {
        sessionUpdate: "available_commands_update",
        availableCommands: [
          {
            name: "context",
            description: "Show context usage",
          },
          {
            name: "compact",
            description: "Compact conversation",
            input: { hint: "focus instructions" },
          },
          ...(warmOnly
            ? [
                {
                  name: "warm-extra",
                  description: "Advertised only by a completed restore",
                },
              ]
            : []),
        ],
      },
    });
  }

  async initialize(_params: InitializeRequest): Promise<InitializeResponse> {
    recordRegression({ kind: "acp", method: "initialize" });
    return {
      protocolVersion: PROTOCOL_VERSION,
      agentInfo: { name: "mock-agent", version: "0.1.0" },
      agentCapabilities: RESUME_ONLY
        ? { loadSession: false, sessionCapabilities: { resume: {} } }
        : { loadSession: true },
    };
  }

  async newSession(params: NewSessionRequest): Promise<NewSessionResponse> {
    if (MOCK_NEW_DELAY_MS > 0) {
      await new Promise((done) => setTimeout(done, MOCK_NEW_DELAY_MS));
    }
    const sessionId = randomUUID();
    if (REGRESSION_BEHAVIOR) {
      recordRegression({
        kind: "acp",
        method: "session/new",
        sessionId,
        cwd: params.cwd,
      });
      this.regressionFirstMcp ??= params.mcpServers;
      if (REGRESSION_BEHAVIOR.onNew?.calls) {
        await this.runRegressionMcp(
          sessionId,
          params.mcpServers,
          REGRESSION_BEHAVIOR.onNew.calls,
        );
      }
    }
    if (params.mcpServers.length > 0) {
      this.mcpServersBySession.set(sessionId, params.mcpServers);
    }
    const session = {
      cwd: params.cwd,
      configOptions: createConfigOptions(),
    };
    this.sessions.set(sessionId, session);
    await this.advertiseCommands(sessionId);
    return { sessionId, configOptions: session.configOptions };
  }

  async loadSession(params: LoadSessionRequest): Promise<LoadSessionResponse> {
    recordSessionCall("load", { sessionId: params.sessionId, cwd: params.cwd });
    if (MOCK_LOAD_DELAY_MS > 0) {
      await new Promise((done) => setTimeout(done, MOCK_LOAD_DELAY_MS));
    }
    if (RESUME_ONLY) {
      throw new Error(
        "E2E: session/load must not be called against a resume-only agent",
      );
    }
    let session = this.sessions.get(params.sessionId);
    if (!session) {
      session = {
        cwd: params.cwd,
        configOptions: createConfigOptions(),
      };
      this.sessions.set(params.sessionId, session);
    }
    if (params.mcpServers.length > 0) {
      this.mcpServersBySession.set(params.sessionId, params.mcpServers);
    }
    if (WARM_ONLY_EXTRA) {
      // Only a restore reports these, so the test can prove the client learned
      // them from the completed warm-up rather than from earlier state.
      const options = createConfigOptions();
      const model = options.find(
        (option) => option.id === "model" && option.type === "select",
      );
      if (model?.type === "select" && Array.isArray(model.options)) {
        model.options = [
          ...(model.options as Array<{ value: string; name: string }>),
          { value: "mock-model-3", name: "Mock Model 3" },
        ] as typeof model.options;
      }
      session.configOptions = options;
      this.sessions.set(params.sessionId, session);
      await this.advertiseCommands(params.sessionId, true);
    } else {
      await this.advertiseCommands(params.sessionId);
    }
    return {
      configOptions: session.configOptions,
    };
  }

  async resumeSession(
    params: ResumeSessionRequest,
  ): Promise<ResumeSessionResponse> {
    recordSessionCall("resume", {
      sessionId: params.sessionId,
      cwd: params.cwd,
    });
    let session = this.sessions.get(params.sessionId);
    if (!session) {
      session = {
        cwd: params.cwd,
        configOptions: createConfigOptions(),
      };
      this.sessions.set(params.sessionId, session);
    }
    if (params.mcpServers && params.mcpServers.length > 0) {
      this.mcpServersBySession.set(params.sessionId, params.mcpServers);
    }
    await this.advertiseCommands(params.sessionId);
    return {
      configOptions: session.configOptions,
    };
  }

  async setSessionConfigOption(
    params: SetSessionConfigOptionRequest,
  ): Promise<SetSessionConfigOptionResponse> {
    const session = this.sessions.get(params.sessionId);
    if (!session) {
      throw new Error(`Unknown session: ${params.sessionId}`);
    }
    session.configOptions = session.configOptions.map((opt) => {
      if (opt.id !== params.configId) return opt;
      if (opt.type === "select") {
        if (typeof params.value !== "string") {
          throw new Error(`Invalid select value for ${params.configId}`);
        }
        const grouped = opt.options.some((choice) => "options" in choice);
        if (grouped) {
          const values = opt.options.flatMap((choice) =>
            "options" in choice ? choice.options : [choice],
          );
          if (!values.some((choice) => choice.value === params.value)) {
            throw new Error(`Unknown select option: ${params.value}`);
          }
        }
        return { ...opt, currentValue: params.value };
      }
      if (typeof params.value !== "boolean") {
        throw new Error(`Invalid boolean value for ${params.configId}`);
      }
      return { ...opt, currentValue: params.value };
    });
    return { configOptions: session.configOptions };
  }

  async prompt(params: PromptRequest): Promise<PromptResponse> {
    const text = params.prompt
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join(" ")
      .trim();
    if (REGRESSION_BEHAVIOR) {
      recordRegression({
        kind: "acp",
        method: "session/prompt",
        sessionId: params.sessionId,
        text,
      });
      const declared = REGRESSION_BEHAVIOR.prompts.find((entry) =>
        text.includes(entry.match),
      );
      if (!declared) {
        recordRegression({
          kind: "undeclared-prompt",
          sessionId: params.sessionId,
          text,
        });
        throw new Error(`No regression prompt behavior declared for: ${text}`);
      }
      return await this.runRegressionPrompt(params, declared);
    }
    return await this.runPrimaryPrompt(params, text);
  }

  private async runPrimaryPrompt(
    params: PromptRequest,
    text: string,
  ): Promise<PromptResponse> {
    if (text.startsWith("E2E_GROUPED_CONFIG_OPTIONS")) {
      const session = this.sessions.get(params.sessionId);
      if (!session) throw new Error(`Unknown session: ${params.sessionId}`);
      session.configOptions = createConfigOptions(true);
      await this.connection.notify("session/update", {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "config_option_update",
          configOptions: session.configOptions,
        },
      });
      return { stopReason: "end_turn" };
    }

    if (text.startsWith("E2E_RETRY_CANCEL")) {
      return await this.runPendingPrompt(params.sessionId, 0);
    }

    if (text.startsWith("E2E_SLOW_PLAN")) {
      return await this.runSlowPlanPrompt(params.sessionId);
    }

    if (text === "E2E_MCP_CROSS_AGENT_HANDOFF") {
      const mcpServers = this.mcpServersBySession.get(params.sessionId) ?? [];
      return await this.runMcpCrossAgentHandoffPrompt(
        params.sessionId,
        mcpServers,
      );
    }

    if (text === "E2E_MCP_CREATE_ON_AGENT") {
      const mcpServers = this.mcpServersBySession.get(params.sessionId) ?? [];
      return await this.runMcpTaskCreateOnAgentPrompt(
        params.sessionId,
        mcpServers,
      );
    }

    if (text.startsWith("E2E_MCP_TASK_LIST")) {
      // Real MCP round trip against the MCP server the WebAgent attached
      // through ACP mcpServers: discover the http entry, call initialize +
      // tools/list + tools/call(task_list), and surface the result as a message.
      const mcpServers = this.mcpServersBySession.get(params.sessionId) ?? [];
      return await this.runMcpTaskListPrompt(params.sessionId, mcpServers);
    }

    if (text === COLLABORATION_PARENT_PROMPT) {
      const mcpServers = this.mcpServersBySession.get(params.sessionId) ?? [];
      return await this.runMcpTaskCollaborationPrompt(
        params.sessionId,
        mcpServers,
      );
    }

    if (text.includes(COLLABORATION_CHILD_INSTRUCTION)) {
      const mcpServers = this.mcpServersBySession.get(params.sessionId) ?? [];
      return await this.runMcpTaskHandoffPrompt(mcpServers);
    }

    if (text.includes(COLLABORATION_DONE_SUMMARY)) {
      // The parent receives the handoff as a delivery; it needs no reply.
      return { stopReason: "end_turn" };
    }

    return await this.runRemainingPrompt(
      params,
      SCREENSHOT_PROMPT_ALIASES.get(text) ?? text,
    );
  }

  // eslint-disable-next-line complexity -- scenario dispatcher intentionally mirrors prompts
  private async runRemainingPrompt(
    params: PromptRequest,
    text: string,
  ): Promise<PromptResponse> {
    if (text.startsWith("E2E_AGENT_IMAGE")) {
      // Text, then an inline image, then more text: the runtime has to keep
      // all three in order and render the image as its own element. The bytes
      // are a real 1x1 PNG, sent the way an agent sends a screenshot.
      await this.connection.notify("session/update", {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Here is the screenshot:" },
        },
      });
      await this.connection.notify("session/update", {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "image",
            mimeType: "image/png",
            data:
              text === "E2E_AGENT_IMAGE_LAYOUT"
                ? largePng(1536, 1024).toString("base64")
                : E2E_AGENT_IMAGE_PNG,
          },
        },
      });
      await this.connection.notify("session/update", {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text:
              text === "E2E_AGENT_IMAGE_LAYOUT"
                ? Array.from({ length: 48 }, (_, i) => `after ${i}`).join(
                    "\n\n",
                  )
                : "That is the full window.",
          },
        },
      });
      return { stopReason: "end_turn" };
    }

    if (text.startsWith("E2E_TOOL_RESULT_IMAGE_PATH")) {
      // A tool result that only names the file it wrote: the exact shape the
      // temporary path adapter recognises. The file is real and its hash
      // matches the marker, so the adapter has everything it verifies.
      const dir = mkdtempSync(join(tmpdir(), "webagent-e2e-image-"));
      const path = join(dir, "image-generated.png");
      const bytes = Buffer.from(E2E_AGENT_IMAGE_PNG, "base64");
      writeFileSync(path, bytes);
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      const toolCallId = `tool-${++this.toolCallCounter}`;
      await this.connection.notify("session/update", {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId,
          title: "image_generation",
          kind: "other",
        },
      });
      await this.connection.notify("session/update", {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId,
          status: "completed",
          content: [
            {
              type: "content",
              content: {
                type: "text",
                text:
                  "Image generated successfully.\n" +
                  `image_id: sha256:${sha256}\n` +
                  `saved_to: ${path}`,
              },
            },
          ],
        },
      });
      await this.connection.notify("session/update", {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text:
              `\n\n[查看图片](${pathToFileURL(path).href})\n\n` +
              `![generated image](${pathToFileURL(path).href})`,
          },
        },
      });
      return { stopReason: "end_turn" };
    }

    if (text.startsWith("E2E_TOOL_RESULT_IMAGE_LAYOUT")) {
      const dir = mkdtempSync(join(tmpdir(), "webagent-e2e-image-layout-"));
      const path = join(dir, "image-generated-large.png");
      const bytes = largePng(1536, 1024);
      writeFileSync(path, bytes);
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      const source = pathToFileURL(path).href;
      const toolCallId = `tool-${++this.toolCallCounter}`;
      await this.connection.notify("session/update", {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId,
          title: "image_generation",
          kind: "other",
        },
      });
      if (text.startsWith("E2E_TOOL_RESULT_IMAGE_LAYOUT_LATE")) {
        await this.connection.notify("session/update", {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text:
                `${Array.from({ length: 36 }, (_, i) => `before ${i}`).join("\n\n")}\n\n` +
                `![delayed image](${source})\n\n` +
                `${Array.from({ length: 24 }, (_, i) => `after ${i}`).join("\n\n")}`,
            },
          },
        });
        setTimeout(() => {
          void this.connection.notify("session/update", {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId,
              status: "completed",
              content: [
                {
                  type: "content",
                  content: {
                    type: "text",
                    text:
                      "Image generated successfully.\n" +
                      `image_id: sha256:${sha256}\n` +
                      `saved_to: ${path}`,
                  },
                },
              ],
            },
          });
        }, 1000);
        return { stopReason: "end_turn" };
      }
      await this.connection.notify("session/update", {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId,
          status: "completed",
          content: [
            {
              type: "content",
              content: {
                type: "text",
                text:
                  "Image generated successfully.\n" +
                  `image_id: sha256:${sha256}\n` +
                  `saved_to: ${path}`,
              },
            },
          ],
        },
      });
      await this.connection.notify("session/update", {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text:
              `${Array.from({ length: 36 }, (_, i) => `before ${i}`).join("\n\n")}\n\n` +
              `![delayed image](${source})`,
          },
        },
      });
      await this.connection.notify("session/update", {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text: `\n\n${Array.from({ length: 24 }, (_, i) => `after ${i}`).join("\n\n")}`,
          },
        },
      });
      return { stopReason: "end_turn" };
    }

    if (text.startsWith("E2E_TOOL_RESULT_IMAGE")) {
      // A picture inside a tool result, exactly as a screenshot tool would
      // return it: a text block and an ACP image content block.
      const [, w, h] = /^E2E_TOOL_RESULT_IMAGE (\d+)x(\d+)$/.exec(text) ?? [];
      const toolCallId = `tool-${++this.toolCallCounter}`;
      await this.connection.notify("session/update", {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId,
          title: "Screenshot tool",
          kind: "other",
        },
      });
      await this.connection.notify("session/update", {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId,
          status: "completed",
          content: [
            {
              type: "content",
              content: { type: "text", text: "captured" },
            },
            {
              type: "content",
              content: {
                type: "image",
                mimeType: "image/png",
                data: w
                  ? largePng(Number(w), Number(h)).toString("base64")
                  : E2E_AGENT_IMAGE_PNG,
              },
            },
          ],
        },
      });
      return { stopReason: "end_turn" };
    }

    if (text.startsWith("E2E_SLOW_TOOL")) {
      const toolCallId = `tool-${++this.toolCallCounter}`;
      await this.connection.notify("session/update", {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId,
          title: "Long-running tool",
          kind: "execute",
          rawInput: { command: "sleep 30" },
        },
      });
      return await new Promise<PromptResponse>((resolve) => {
        this.pendingPrompts.set(params.sessionId, { resolve });
      });
    }

    if (text.startsWith("E2E_SLOW")) {
      return await new Promise<PromptResponse>((resolve) => {
        this.pendingPrompts.set(params.sessionId, { resolve });
      });
    }

    // Reads each attachment in the prompt and emits a tool_call whose
    // title + rawInput.path reference the absolute uuid path. Used by
    // the attachment-label-egress E2E spec to verify the server
    // rewrites the path to `<name> [#<id4>]` at egress.
    if (text.startsWith("E2E_READ_ATTACHMENT")) {
      const fileUris = params.prompt
        .filter((p) => p.type === "resource_link")
        .map((p) => (p as { type: "resource_link"; uri: string }).uri)
        .filter((u): u is string => typeof u === "string");
      for (const uri of fileUris) {
        const path = uri.startsWith("file://")
          ? decodeURIComponent(uri.slice(7))
          : uri;
        const toolCallId = `tool-${++this.toolCallCounter}`;
        await this.connection.notify("session/update", {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId,
            title: `Read ${path}`,
            kind: "read",
            rawInput: { path },
          },
        });
        await this.connection.notify("session/update", {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId,
            status: "completed",
          },
        });
      }
      return { stopReason: "end_turn" };
    }

    if (text.startsWith("E2E_PERMISSION")) {
      if (text.startsWith("E2E_PERMISSION_TWICE")) {
        const first = await this.runPermissionStep(
          params.sessionId,
          "Sensitive command 1",
          "echo sensitive-1",
        );
        const second = await this.runPermissionStep(
          params.sessionId,
          "Sensitive command 2",
          "echo sensitive-2",
        );
        const granted =
          first.outcome.outcome === "selected" &&
          second.outcome.outcome === "selected";
        await this.connection.notify("session/update", {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: granted
                ? "Both permissions granted"
                : "A permission was denied",
            },
          },
        });
        return { stopReason: granted ? "end_turn" : "cancelled" };
      }

      const permission = await this.runPermissionStep(
        params.sessionId,
        "Sensitive command",
        "echo sensitive",
      );
      await this.connection.notify("session/update", {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text:
              permission.outcome.outcome === "selected"
                ? "Permission granted"
                : "Permission denied",
          },
        },
      });
      return {
        stopReason:
          permission.outcome.outcome === "selected" ? "end_turn" : "cancelled",
      };
    }

    if (text.startsWith("E2E_TOOL_EDIT")) {
      const toolCallId = `tool-${++this.toolCallCounter}`;
      const emit = (update: Record<string, unknown>) =>
        this.connection.notify("session/update", {
          sessionId: params.sessionId,
          update,
        });
      await emit({
        sessionUpdate: "tool_call",
        toolCallId,
        title: "Edit File",
        kind: "edit",
        rawInput: {
          path: "src/server.ts",
          old_str: 'const PORT = 3000;\nconst HOST = "localhost";',
          new_str:
            'const PORT = parseInt(process.env.PORT || "8080");\nconst HOST = "0.0.0.0";',
        },
      });
      await emit({
        sessionUpdate: "tool_call_update",
        toolCallId,
        status: "completed",
        rawOutput: { ok: true },
      });
      await emit({
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text: "Updated the server config to use environment variables.",
        },
      });
      return { stopReason: "end_turn" };
    }

    if (text.startsWith("E2E_TOOL_CREATE")) {
      const toolCallId = `tool-${++this.toolCallCounter}`;
      await this.connection.notify("session/update", {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId,
          title: "Create File",
          kind: "edit",
          rawInput: {
            path: "src/config.ts",
            file_text:
              'export interface Config {\n  port: number;\n  host: string;\n  dataDir: string;\n}\n\nexport const defaults: Config = {\n  port: 8080,\n  host: "0.0.0.0",\n  dataDir: "./data",\n};\n',
          },
        },
      });
      await this.connection.notify("session/update", {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId,
          status: "completed",
        },
      });
      await this.connection.notify("session/update", {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text: "Created the config module with default values.",
          },
        },
      });
      return { stopReason: "end_turn" };
    }

    if (text.startsWith("E2E_FINAL_ANSWER_STREAM")) {
      return await this.runFinalAnswerStream(params.sessionId, text);
    }

    await this.connection.notify("session/update", {
      sessionId: params.sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: `Echo: ${text}` },
      },
    });
    return { stopReason: "end_turn" };
  }

  private async runFinalAnswerStream(
    sessionId: string,
    scenario: string,
  ): Promise<PromptResponse> {
    const toolCallId = `tool-${++this.toolCallCounter}`;
    const toolText =
      "<final_answer>\nCommands run:\n- `npm test`\nResult: passed";
    const continuation = scenario.includes("EXACT")
      ? ""
      : "Parent narration remains visible.";
    await this.connection.notify("session/update", {
      sessionId,
      update: {
        sessionUpdate: "tool_call",
        toolCallId,
        title: "Run validation",
        kind: "other",
      },
    });
    if (scenario.includes("NESTED")) {
      const nestedId = `tool-${++this.toolCallCounter}`;
      await this.connection.notify("session/update", {
        sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: nestedId,
          title: "Run nested validation",
          kind: "execute",
        },
      });
      await this.connection.notify("session/update", {
        sessionId,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: nestedId,
          status: "completed",
          content: [
            {
              type: "content",
              content: { type: "text", text: "nested command output" },
            },
          ],
        },
      });
    }
    const split = 24;
    if (scenario.includes("WRAPPER_FIRST")) {
      await this.sendFinalAnswerCompletion(sessionId, toolCallId, toolText);
    }
    await this.connection.notify("session/update", {
      sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: toolText.slice(0, split) },
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 2000));
    if (!scenario.includes("WRAPPER_FIRST")) {
      await this.sendFinalAnswerCompletion(sessionId, toolCallId, toolText);
    }
    await this.connection.notify("session/update", {
      sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text: `${toolText.slice(split)}${continuation}`,
        },
      },
    });
    return { stopReason: "end_turn" };
  }

  private async sendFinalAnswerCompletion(
    sessionId: string,
    toolCallId: string,
    text: string,
  ): Promise<void> {
    await this.connection.notify("session/update", {
      sessionId,
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId,
        status: "completed",
        content: [
          {
            type: "content",
            content: { type: "text", text },
          },
        ],
      },
    });
  }

  private async runPermissionStep(
    sessionId: string,
    title: string,
    command: string,
  ) {
    const toolCallId = `tool-${++this.toolCallCounter}`;
    await this.connection.notify("session/update", {
      sessionId,
      update: {
        sessionUpdate: "tool_call",
        toolCallId,
        title,
        kind: "execute",
        rawInput: { command },
      },
    });
    const permission = await this.connection.request(
      "session/request_permission",
      {
        sessionId,
        toolCall: {
          toolCallId,
          title,
          kind: "execute",
          status: "pending",
          rawInput: { command },
        },
        options: [
          { optionId: "allow", kind: "allow_once", name: "Allow" },
          { optionId: "deny", kind: "reject_once", name: "Deny" },
        ],
      },
    );
    await this.connection.notify("session/update", {
      sessionId,
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId,
        status:
          permission.outcome.outcome === "selected" ? "completed" : "failed",
      },
    });
    return permission;
  }

  async cancel(params: CancelNotification): Promise<void> {
    recordRegression({
      kind: "acp",
      method: "session/cancel",
      sessionId: params.sessionId,
    });
    const pending = this.pendingPrompts.get(params.sessionId);
    if (!pending) return;
    const retryAttempts = this.retryCancelAttempts.get(params.sessionId);
    if (retryAttempts === 0) {
      this.retryCancelAttempts.set(params.sessionId, 1);
      return;
    }
    this.retryCancelAttempts.delete(params.sessionId);
    this.pendingPrompts.delete(params.sessionId);
    recordRegression({ kind: "wait-released", sessionId: params.sessionId });
    pending.resolve({ stopReason: "cancelled" });
  }

  async authenticate(): Promise<void> {}
}

const stream = ndJsonStream(
  Writable.toWeb(process.stdout),
  Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>,
);

const app = agent({ name: "mock-agent" });
let mock: MockAgent | null = null;
function agentInstance(): MockAgent {
  if (!mock) throw new Error("mock agent used before connect");
  return mock;
}

app.onConnect((connection) => {
  mock = new MockAgent(connection.client);
});
app.onRequest("initialize", ({ params }) => agentInstance().initialize(params));
app.onRequest("session/new", ({ params }) =>
  agentInstance().newSession(params),
);
app.onRequest("session/load", ({ params }) =>
  agentInstance().loadSession(params),
);
app.onRequest("session/resume", ({ params }) =>
  agentInstance().resumeSession(params),
);
app.onRequest("session/set_config_option", ({ params }) =>
  agentInstance().setSessionConfigOption(params),
);
app.onRequest("session/prompt", ({ params }) => agentInstance().prompt(params));
app.onRequest("authenticate", () => agentInstance().authenticate());
app.onNotification("session/cancel", ({ params }) =>
  agentInstance().cancel(params),
);

app.connect(stream);
