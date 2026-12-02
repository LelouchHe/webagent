// Unified validation and submission pipeline shared by `/new`, `+`, and `/clear`.

import * as api from "./api.ts";
import { HTTP_STATUS } from "../../src/http-status.ts";
import {
  coordinateLookupNeed,
  parseCoordinate,
  resolveCreateCwd,
  startsWithBareHostSyntax,
  type ParsedCoordinate,
} from "./create-command.ts";
import { foldCwdPath } from "./file-browser.ts";
import { state } from "./state.ts";

export type CoordinateMode = "new" | "plus" | "clear";

export interface SubmissionContext {
  readonly sourceTaskId: string | null;
  readonly sourceCwd: string | null;
  readonly sourceAgentId: string | null;
  readonly taskSwitchGen: number;
  readonly connectionEpoch: number;
}

export function captureSubmissionContext(): SubmissionContext {
  return {
    sourceTaskId: state.taskId,
    sourceCwd: state.taskCwd,
    sourceAgentId: state.taskAgentId,
    taskSwitchGen: state.taskSwitchGen,
    connectionEpoch: state.connectionEpoch,
  };
}

export function isNavCurrent(ctx: SubmissionContext): boolean {
  return (
    state.taskSwitchGen === ctx.taskSwitchGen &&
    state.connectionEpoch === ctx.connectionEpoch
  );
}

export function isConnCurrent(ctx: SubmissionContext): boolean {
  return state.connectionEpoch === ctx.connectionEpoch;
}

function isFenceCurrent(ctx: SubmissionContext, mode: CoordinateMode): boolean {
  return mode === "plus" ? isConnCurrent(ctx) : isNavCurrent(ctx);
}

export function ownerAddress(sourceTaskId: string | null): api.MachineAddress {
  return sourceTaskId ? { at: sourceTaskId } : {};
}

export function targetAddress(
  sourceTaskId: string | null,
  host: string | null,
): api.MachineAddress {
  return {
    ...(sourceTaskId ? { at: sourceTaskId } : {}),
    ...(host ? { host } : {}),
  };
}

export type CoordinateSubmissionOutcome =
  | { kind: "aborted" }
  | { kind: "error"; error: string }
  | {
      kind: "ok";
      agentId: string | null;
      host: string | null;
      cwd?: string;
      /** True when the user explicitly supplied a path (used by `/clear` status message). */
      explicitPath: boolean;
    };

function formatApiError(err: unknown): string {
  if (err instanceof api.ApiError) {
    if (
      err.status === HTTP_STATUS.NOT_FOUND &&
      err.code === "task_not_routed"
    ) {
      return "source task is no longer reachable";
    }
    return err.message;
  }
  return err instanceof Error ? err.message : String(err);
}

async function resolveCrossHostSubmission(
  ctx: SubmissionContext,
  coord: Extract<ParsedCoordinate, { host: string }>,
  mode: CoordinateMode,
): Promise<CoordinateSubmissionOutcome> {
  if (mode === "clear") {
    return {
      kind: "error",
      error: "Changing host is not supported in /clear; use /new agent@host:",
    };
  }

  let targetDir: api.AgentDirectoryResponse;
  try {
    targetDir = await api.getAgents(
      targetAddress(ctx.sourceTaskId, coord.host),
    );
  } catch (err) {
    if (!isFenceCurrent(ctx, mode)) return { kind: "aborted" };
    return { kind: "error", error: formatApiError(err) };
  }
  if (!isFenceCurrent(ctx, mode)) return { kind: "aborted" };

  const targetIds = targetDir.agents.map((a) => a.id);
  let resolvedAgentId: string;
  if (coord.agentId !== null) {
    if (!targetIds.includes(coord.agentId)) {
      return {
        kind: "error",
        error: `host "${coord.host}" has no agent "${coord.agentId}" (has: ${targetIds.join(", ") || "none"})`,
      };
    }
    resolvedAgentId = coord.agentId;
  } else {
    if (!targetDir.defaultAgentId) {
      return {
        kind: "error",
        error: `host "${coord.host}" has no default agent`,
      };
    }
    resolvedAgentId = targetDir.defaultAgentId;
  }

  const trimmedCwd = coord.cwd.trim();
  if (trimmedCwd === "") {
    return {
      kind: "ok",
      agentId: resolvedAgentId,
      host: coord.host,
      cwd: undefined,
      explicitPath: false,
    };
  }

  const checked = await resolveCreateCwd(trimmedCwd, {
    base: null,
    address: targetAddress(ctx.sourceTaskId, coord.host),
    crossHost: coord.host,
  });
  if (!isFenceCurrent(ctx, mode)) return { kind: "aborted" };
  if ("error" in checked) {
    return { kind: "error", error: checked.error };
  }
  return {
    kind: "ok",
    agentId: resolvedAgentId,
    host: coord.host,
    cwd: checked.cwd,
    explicitPath: true,
  };
}

/**
 * Parse, validate, and precheck a coordinate input for `/new`, `+`, or `/clear`.
 *
 * Uses only the captured `SubmissionContext` (never re-reads live `state.taskId`
 * or `state.taskCwd`) and enforces the entry's generation fence around every
 * async step.
 */
export async function resolveCoordinateSubmission(
  ctx: SubmissionContext,
  rawField: string,
  mode: CoordinateMode,
): Promise<CoordinateSubmissionOutcome> {
  const trimmed = rawField.trim();

  // Bare fast paths: no metadata fetch or browser precheck.
  if (trimmed === "") {
    if (mode === "clear") {
      return {
        kind: "ok",
        agentId: null,
        host: null,
        cwd: undefined,
        explicitPath: false,
      };
    }
    if (mode === "new") {
      return {
        kind: "ok",
        agentId: null,
        host: null,
        cwd: ctx.sourceCwd ?? undefined,
        explicitPath: false,
      };
    }
    if (!ctx.sourceCwd) {
      return { kind: "error", error: "No active task cwd" };
    }
    return {
      kind: "ok",
      agentId: null,
      host: null,
      cwd: ctx.sourceCwd,
      explicitPath: false,
    };
  }

  // Reject `@name` host syntax on `/clear` before any metadata or path probe.
  if (mode === "clear" && startsWithBareHostSyntax(rawField)) {
    return {
      kind: "error",
      error: "Changing host is not supported in /clear; use /new agent@host:",
    };
  }

  // Only wait for N's agents or hosts when a plausible `xxx:` prefix needs disambiguation.
  const need = coordinateLookupNeed(rawField);
  let ownerAgents: string[] = [];
  let ownerHosts: string[] = [];
  if (need === "agents") {
    try {
      const dir = await api.getAgents(ownerAddress(ctx.sourceTaskId));
      ownerAgents = dir.agents.map((a) => a.id);
    } catch (err) {
      if (!isFenceCurrent(ctx, mode)) return { kind: "aborted" };
      return { kind: "error", error: formatApiError(err) };
    }
    if (!isFenceCurrent(ctx, mode)) return { kind: "aborted" };
  } else if (need === "hosts") {
    try {
      const hosts = await api.getHosts(ownerAddress(ctx.sourceTaskId));
      ownerHosts = hosts.map((h) => h.name);
    } catch (err) {
      if (!isFenceCurrent(ctx, mode)) return { kind: "aborted" };
      return { kind: "error", error: formatApiError(err) };
    }
    if (!isFenceCurrent(ctx, mode)) return { kind: "aborted" };
  }

  const coord = parseCoordinate(rawField, ownerAgents, ownerHosts);
  if (coord.host !== null) {
    return resolveCrossHostSubmission(ctx, coord, mode);
  }

  // Same-machine path (with optional local agent)
  const rawPath = coord.agentId !== null ? coord.cwd.trim() : trimmed;
  const checked = await resolveCreateCwd(rawPath, {
    base: ctx.sourceCwd,
    address: ownerAddress(ctx.sourceTaskId),
  });
  if (!isFenceCurrent(ctx, mode)) return { kind: "aborted" };
  if ("error" in checked) {
    return { kind: "error", error: checked.error };
  }

  return {
    kind: "ok",
    agentId: coord.agentId,
    host: null,
    cwd: foldCwdPath(checked.cwd),
    explicitPath: rawPath !== "",
  };
}
