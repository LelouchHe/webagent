import { randomUUID } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  DirectoryError,
  isTaskCreateError,
  type AgentCaller,
  type DirectoryOps,
  type TaskOps,
} from "../api/index.ts";
import type { AgentConfigOption } from "../contracts/index.ts";
import { toTaskQueryWire, toTaskReadWire } from "../task-history.ts";
import { TASK_UPDATE_STATUSES } from "../shared/workflow-status.ts";
import {
  agentStartError,
  configOverrideError,
  unconfiguredAgentError,
} from "./create-errors.ts";

const TASK_CREATE_DESCRIPTION =
  "Create a direct child Task. It does not run until it receives a message. " +
  "Use `agent_list` to discover available agents and `agent_get` to inspect their options; " +
  "omit `agent` to inherit this Task's agent.";

const TASK_CREATE_HOST_DESCRIPTION =
  "Configured Host; use `host_list` to discover available hosts. " +
  "Omit or use null for local. A remote host requires an explicit bare agent id.";

function projectSelectOptions(configOptions: readonly AgentConfigOption[]) {
  return configOptions
    .filter(
      (option): option is Extract<AgentConfigOption, { type: "select" }> =>
        option.type === "select",
    )
    .map((option) => ({
      id: option.id,
      name: option.name,
      values: option.options.map(({ value, name }) => ({ value, name })),
    }));
}

const TASK_ID = z.string().trim().min(1).max(256);
const BODY = z
  .string()
  .max(64 * 1024)
  .refine((value) => value.trim().length > 0, "Body must not be empty");

function jsonContent(value: unknown): {
  content: Array<{ type: "text"; text: string }>;
} {
  return {
    content: [{ type: "text", text: JSON.stringify(value) }],
  };
}

function accepted(): {
  content: Array<{ type: "text"; text: string }>;
} {
  return jsonContent({ accepted: true });
}

function unavailable(): never {
  throw new Error("Task MCP tools are not configured");
}

/** Registration inputs that come from the running deployment, not the request. */
export interface McpToolRegistrationOptions {
  /** Neutral directory port for agent_list, agent_get, and host_list. */
  directoryTools?: DirectoryOps;
  /** Non-empty gates the presence of `task_create`'s `host` parameter. */
  configuredHostIds?: readonly string[];
}

/**
 * MCP-scoped request principal: pairs the immutable Core `AgentCaller` with
 * the MCP-only `initializing` handshake window flag.
 */
export interface McpToolPrincipal {
  readonly caller: AgentCaller;
  readonly initializing: boolean;
}

/** The subset of `TaskOps` commands registered as MCP tools. */
export type McpTaskOps = Pick<
  TaskOps,
  "list" | "query" | "read" | "cancel" | "create" | "send" | "update"
>;

/** Register the Agent-facing Task control-plane tools. */
export function registerMcpTools(
  server: McpServer,
  principal: McpToolPrincipal,
  host?: McpTaskOps,
  options: McpToolRegistrationOptions = {},
): void {
  /**
   * Business tools never run in the pending window, and every call re-checks
   * the caller's authority. The error text is explicit so an agent can tell
   * "not yet" from "not allowed".
   */
  const guard = (): void => {
    if (!host) unavailable();
    if (principal.initializing) throw new Error("initializing");
  };

  const guardDirectory = (): DirectoryOps => {
    if (!options.directoryTools) {
      throw new Error("Directory MCP tools are not configured");
    }
    if (principal.initializing) throw new Error("initializing");
    return options.directoryTools;
  };

  server.registerTool(
    "task_list",
    {
      description:
        "List the current Task, its parent, and its direct children. " +
        "Remote children carry host and optional unreachable. " +
        "workflowStatus is the last typed update or the runtime turn status " +
        "(`running`, `idle`); it is not a lifecycle terminal. executionState is " +
        "the live runtime (`agent`, `bash`, or `idle`). lastEventAt is the " +
        "created_at of the latest persisted event of any type, or null. " +
        "lastAgentActivityAt is the latest agent-runtime event (output, " +
        "thinking, tool call, plan, or permission request), or null.",
      inputSchema: {},
    },
    async () => {
      guard();
      return jsonContent({ tasks: await host!.list(principal.caller) });
    },
  );

  server.registerTool(
    "task_query",
    {
      description:
        "List a flat event index for a visible Task. " +
        "Rows include task-local seq, type, byte size, and bounded projections; thinking rows are included. " +
        "Reads never start an execution.",
      inputSchema: {
        task_id: TASK_ID.nullable()
          .optional()
          .describe(
            "Visible Task ID; null or omission defaults to the current Task",
          ),
        text: z
          .string()
          .min(1)
          // Zod's own `.max()` counts UTF-16 code units while the documented
          // limit is code points (and JSON Schema's `maxLength` is code
          // points), so validate the unit the contract names and advertise it
          // for clients separately.
          .refine((value) => Array.from(value).length <= 128, {
            message: "Search text must be at most 128 code points",
          })
          .meta({ maxLength: 128 })
          .nullable()
          .optional()
          .describe(
            "Fixed string to find (max 128 code points); ASCII case folding only; null is omitted",
          ),
        // Not z.tuple(): that advertises array-form `items` (draft-07) or
        // `prefixItems` (2020-12), which sit outside the OpenAI
        // function-calling subset and make OpenAI-compatible providers
        // (Xiaomi MiMo, Moonshot) reject the whole request with a 400. A
        // 2-element array carries the identical constraint, and the transform
        // keeps the tuple type the host contract expects. The MCP SDK converts
        // input schemas with io: "input", so it sees the array, not the
        // transform.
        range: z
          .array(z.number().int())
          .length(2)
          .transform((value): [number, number] => [value[0], value[1]])
          .nullable()
          .optional()
          .describe("Inclusive seq range; negative values index from max_seq"),
      },
    },
    async ({ task_id, text, range }) => {
      guard();
      return jsonContent(
        toTaskQueryWire(
          await host!.query(principal.caller, {
            taskId: task_id ?? undefined,
            text: text ?? undefined,
            range: range ?? undefined,
          }),
        ),
      );
    },
  );

  server.registerTool(
    "task_read",
    {
      description:
        "Read complete persisted event rows of a visible Task by task-local sequence. " +
        "Duplicate seqs are removed and rows return in ascending order; thinking events are included. " +
        "Reads never start an execution.",
      inputSchema: {
        task_id: TASK_ID.nullable()
          .optional()
          .describe(
            "Visible Task ID; null or omission defaults to the current Task",
          ),
        seqs: z
          .array(z.number().int().min(1))
          .min(1)
          .describe("Task-local event sequences to read"),
      },
    },
    async ({ task_id, seqs }) => {
      guard();
      return jsonContent(
        toTaskReadWire(
          await host!.read(principal.caller, {
            taskId: task_id ?? undefined,
            seqs,
          }),
        ),
      );
    },
  );

  server.registerTool(
    "task_create",
    {
      description: TASK_CREATE_DESCRIPTION,
      inputSchema: z.strictObject({
        title: z
          .string()
          .trim()
          .min(1)
          .max(256)
          .refine((value) => !value.includes("/"), "Title must not contain '/'")
          .describe("Task title"),
        cwd: z
          .string()
          .trim()
          .min(1)
          .max(4096)
          .nullable()
          .optional()
          .describe(
            "Working directory; null or omission inherits the current Task",
          ),
        agent: z
          .string()
          .trim()
          .min(1)
          .refine((value) => !value.includes("@"), "agent must be a bare id")
          .nullable()
          .optional()
          .describe(
            "Execution agent; null or omission inherits the current Task's agent",
          ),
        ...((options.configuredHostIds?.length ?? 0) > 0
          ? {
              host: z
                .string()
                .trim()
                .min(1)
                .nullable()
                .optional()
                .describe(TASK_CREATE_HOST_DESCRIPTION),
            }
          : {}),
        model: z
          .string()
          .trim()
          .min(1)
          .max(256)
          .nullable()
          .optional()
          .describe(
            "Model override; null or omission inherits the current Task",
          ),
        thinking: z
          .string()
          .trim()
          .min(1)
          .max(64)
          .nullable()
          .optional()
          .describe(
            "Thinking level override; null or omission inherits the current Task",
          ),
      }),
    },
    async ({ title, cwd, agent, host: remoteHost, model, thinking }) => {
      guard();
      try {
        return jsonContent({
          taskId: (
            await host!.create(principal.caller, {
              title,
              cwd: cwd ?? undefined,
              agentId: agent ?? undefined,
              ...(remoteHost == null ? {} : { host: remoteHost as string }),
              model: model ?? undefined,
              thinking: thinking ?? undefined,
              parentId: principal.caller.taskId,
              inheritFromTaskId: principal.caller.taskId,
              source: "agent",
              opId: randomUUID(),
            })
          ).task.id,
        });
      } catch (error) {
        if (isTaskCreateError(error)) {
          const classified = error;
          switch (classified.kind) {
            case "agent_not_configured":
              throw new Error(unconfiguredAgentError(classified.agentId), {
                cause: error,
              });
            case "agent_start":
              throw new Error(
                agentStartError(classified.agentId, classified.reason),
                { cause: error },
              );
            case "config":
              throw new Error(configOverrideError(classified), {
                cause: error,
              });
            case "input":
              throw new Error(classified.clientMessage, { cause: error });
            case "conflict":
            case "deleted":
              throw new Error(classified.message, { cause: error });
            case "host_not_configured":
              throw new Error(`Host ${classified.host} is not configured`, {
                cause: error,
              });
            case "remote_config":
              throw new Error(
                `Remote task creation does not support ${classified.logicalId} overrides`,
                { cause: error },
              );
            case "rejected":
              throw new Error(
                `Remote task creation rejected by ${classified.host}: ${classified.reason}`,
                { cause: error },
              );
            case "not_sent":
              throw new Error(
                `Remote task request was not sent to ${classified.host}: ${classified.reason}`,
                { cause: error },
              );
            case "unknown":
              throw new Error(
                `Remote task creation result is unknown for ${classified.host}: ${classified.reason}`,
                { cause: error },
              );
            case "partial_success":
              throw new Error(
                `Remote task ${classified.remoteTaskId} was created on ${classified.host}, but the local link could not be registered`,
                { cause: error },
              );
          }
        }
        throw error;
      }
    },
  );

  server.registerTool(
    "task_cancel",
    {
      description:
        "Stop a child Task's current work. The Task and its history remain available.",
      inputSchema: {
        target: TASK_ID.describe("Stable child Task ID"),
        reason: BODY.describe("Reason recorded with the cancellation"),
      },
    },
    async ({ target, reason }) => {
      guard();
      const result = await host!.cancel({
        kind: "agent",
        principal: principal.caller,
        targetTaskId: target,
        reason,
      });
      switch (result.kind) {
        case "ok":
          return jsonContent(result.outcome);
        case "not_found":
          throw new Error("task_not_found");
        case "target_not_allowed":
          throw new Error("target_not_allowed");
        case "execution_replaced":
          throw new Error("execution_replaced");
        case "agent_not_ready":
          throw new Error(`Agent is not ready for task ${result.taskId}`);
        case "remote_rejected":
          throw new Error(
            `Remote task cancel rejected by ${result.host}: ${result.reason}`,
          );
        case "remote_unknown":
          throw new Error(
            `Remote task cancel result is unknown for ${result.host}: ${result.reason}`,
          );
      }
    },
  );

  server.registerTool(
    "task_send",
    {
      description:
        "Queue a durable message to a visible Task (local, linked remote child, or this Task's external parent). " +
        "Accepted means the message is durably queued locally; a linked remote peer receives it via the link outbox. " +
        "It is delivered at the recipient's next turn boundary and wakes it. " +
        "An agent's message to its direct child opens or keeps open the account for that edge once it is delivered.",
      inputSchema: {
        target: TASK_ID.describe("Stable target Task ID"),
        body: BODY.describe("Message body, delivered verbatim"),
      },
    },
    async ({ target, body }) => {
      guard();
      await host!.send(principal.caller, target, body);
      return accepted();
    },
  );

  server.registerTool(
    "task_update",
    {
      description:
        "Record a typed update for the current Task and set its workflowStatus. " +
        "`done` and `blocked` are delivered to the requester (the source of the open account, or the current parent when none is open), wake it, and settle the account, even when late. " +
        "`waiting` is only recorded: it is not delivered, wakes no one, and leaves the account open; the result says when the runtime cannot see what will wake this Task. " +
        "Any update satisfies the current turn's account check. The Task is not deleted or closed.",
      inputSchema: {
        status: z
          .enum(TASK_UPDATE_STATUSES)
          .describe(
            "`done`: the work is complete. `blocked`: progress needs the requester, a human, an external event, missing information, or permission. `waiting`: work continues without the requester, and a Task this one dispatched or its own background work will wake it.",
          ),
        body: BODY.describe(
          "Update body, delivered verbatim with done or blocked",
        ),
      },
    },
    async ({ status, body }) => {
      guard();
      const { note } = await host!.update(principal.caller, status, body);
      return jsonContent({ accepted: true, ...(note ? { note } : {}) });
    },
  );

  async function runDirectoryTool<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof DirectoryError) {
        throw new Error(`${err.code}: ${err.message}`, { cause: err });
      }
      throw err;
    }
  }

  const hostParam = z
    .string()
    .trim()
    .min(1)
    .nullable()
    .optional()
    .describe("Configured Host name; omit or use null for local");

  server.registerTool(
    "agent_list",
    {
      description:
        "List configured execution agents on the local instance or a configured remote Host. Read-only; never starts any agent process.",
      inputSchema: { host: hostParam },
    },
    async ({ host: targetHost }) =>
      runDirectoryTool(async () => {
        const directory = guardDirectory();
        const normalizedHost = targetHost ?? undefined;
        const result = await directory.listAgents(
          principal.caller,
          normalizedHost,
        );
        return jsonContent({
          host: normalizedHost ?? null,
          default_agent_id: result.defaultAgentId,
          agents: result.agents.map((entry) => ({
            agent_id: entry.id,
            name: entry.info?.name ?? null,
            version: entry.info?.version ?? null,
          })),
        });
      }),
  );

  server.registerTool(
    "agent_get",
    {
      description:
        "Get details and selectable configuration options (such as model and thinking) for one configured agent on the local instance or a configured remote Host. " +
        "When the process has not yet observed options, this triggers a probe that may start the agent process and take several seconds; reads return the process's in-memory snapshot, which real sessions may update.",
      inputSchema: {
        agent_id: z.string().trim().min(1).describe("Configured bare agent id"),
        host: hostParam,
      },
    },
    async ({ agent_id, host: targetHost }) =>
      runDirectoryTool(async () => {
        const directory = guardDirectory();
        const normalizedHost = targetHost ?? undefined;
        const current = await directory.getAgent(
          principal.caller,
          agent_id,
          normalizedHost,
        );
        const resolved =
          current.configOptions === null
            ? await directory.probeAgent(
                principal.caller,
                agent_id,
                normalizedHost,
              )
            : current;
        return jsonContent({
          host: normalizedHost ?? null,
          agent_id: resolved.id,
          name: resolved.info?.name ?? null,
          version: resolved.info?.version ?? null,
          options: projectSelectOptions(resolved.configOptions ?? []),
        });
      }),
  );

  server.registerTool(
    "host_list",
    {
      description:
        "List remote Hosts configured on this instance with their current connection state. Read-only; never starts any agent process.",
      inputSchema: {},
    },
    async () =>
      runDirectoryTool(async () => {
        const hosts = await guardDirectory().listHosts(principal.caller);
        return jsonContent({
          hosts: hosts.map(({ name, state, reason, since }) => ({
            name,
            state,
            ...(reason ? { reason } : {}),
            since,
          })),
        });
      }),
  );
}
