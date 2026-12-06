import type { ReloadAgentResult } from "../api/index.ts";
import { HTTP_STATUS } from "../http-status.ts";
import type { RouteContext } from "./shared.ts";
import { json } from "./shared.ts";

export function writeAgentReloadResult(
  res: RouteContext["res"],
  result: ReloadAgentResult,
): void {
  switch (result.kind) {
    case "ok":
      json(res, HTTP_STATUS.OK, { ok: true });
      return;
    case "manager_unavailable":
      json(res, HTTP_STATUS.SERVICE_UNAVAILABLE, {
        error: "Task manager not available",
      });
      return;
    case "invalid_input":
      json(res, HTTP_STATUS.BAD_REQUEST, { error: result.message });
      return;
    case "no_binding":
      json(res, HTTP_STATUS.CONFLICT, {
        error: "Task has no agent to reload",
      });
      return;
    case "not_found":
      json(res, HTTP_STATUS.NOT_FOUND, { error: result.message });
      return;
    case "agent_not_ready":
      json(res, HTTP_STATUS.SERVICE_UNAVAILABLE, {
        error: "Agent not ready yet",
      });
      return;
    case "already_reloading":
      json(res, HTTP_STATUS.CONFLICT, { error: result.message });
      return;
    case "failed":
      json(res, HTTP_STATUS.INTERNAL_SERVER_ERROR, {
        error: result.message,
      });
      return;
  }
}

export async function handleTaskAgentReload(
  ctx: RouteContext,
  rawTaskId: string,
): Promise<void> {
  const taskId = decodeURIComponent(rawTaskId);
  const result = await ctx.deps.system.reloadAgent(async () => ({
    kind: "ok",
    taskId,
  }));
  writeAgentReloadResult(ctx.res, result);
}
