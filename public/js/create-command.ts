// Shared preview and cwd-resolution helpers for the two task-create entry
// points, `+` and `/new`.
//
// Both menus preview a cwd value and must render it unambiguously, and both
// must send the same resolved path the preview describes, so these rules live
// here rather than in either consumer (task-command.ts imports
// slash-commands.ts, so it cannot be the shared home).

import { state } from "./state.ts";
import { foldCwdPath, resolveViewPath } from "./file-browser.ts";
import * as api from "./api.ts";
import { HTTP_STATUS } from "../../src/http-status.ts";
import { getDefaultAgentId } from "./agent-directory.ts";

const AGENT_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

export type ParsedCoordinate =
  | { agentId: null; host: null; cwd: string }
  | { agentId: string; host: null; cwd: string }
  | { agentId: string | null; host: string; cwd: string };

export function isAbsoluteOrHomePath(raw: string): boolean {
  return (
    raw.startsWith("/") ||
    /^[A-Za-z]:[\\/]/.test(raw) ||
    raw === "~" ||
    raw.startsWith("~/") ||
    raw.startsWith("~\\")
  );
}

export function isUnsupportedTildeUser(raw: string): boolean {
  return (
    raw.startsWith("~") &&
    raw !== "~" &&
    !raw.startsWith("~/") &&
    !raw.startsWith("~\\")
  );
}

/**
 * Detect a partially typed host coordinate before `:` (e.g. `@`, `@web`,
 * `pi@`, `pi@web`) so `/new` and `+` can offer host completion.
 */
export function parsePartialHostCoordinate(
  rawRemainder: string,
): { agentId: string | null; hostQuery: string } | null {
  const trimmed = rawRemainder.trim();
  if (
    !trimmed ||
    /\s/u.test(trimmed) ||
    trimmed.startsWith("./") ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("~") ||
    trimmed.includes(":")
  ) {
    return null;
  }
  const atIdx = trimmed.indexOf("@");
  if (atIdx === -1) return null;
  const agentPart = trimmed.slice(0, atIdx);
  const hostQuery = trimmed.slice(atIdx + 1);
  if (hostQuery.includes("@")) return null;
  if (agentPart !== "" && !AGENT_ID_PATTERN.test(agentPart)) return null;
  return { agentId: agentPart || null, hostQuery };
}

/**
 * Whether a raw coordinate field has a colon prefix that requires N's agents
 * or hosts to disambiguate from a plain path.
 */
export function coordinateLookupNeed(
  rawRemainder: string,
): "none" | "agents" | "hosts" {
  const token = firstToken(rawRemainder);
  if (!token || token.text.startsWith("./")) return "none";
  const colon = token.text.indexOf(":");
  if (colon === -1) return "none";
  const prefix = token.text.slice(0, colon);
  if (prefix.includes("@")) return "hosts";
  return "agents";
}

/**
 * Locate the first token of a raw remainder without touching anything after
 * it. The ECMAScript `\s` class (TAB and full-width spaces included) defines
 * the boundary, but it is only ever used to *find* the prefix: the suffix is
 * never normalized.
 */
function firstToken(
  raw: string,
): { start: number; end: number; text: string } | null {
  const start = raw.search(/\S/u);
  if (start === -1) return null;
  const relativeEnd = raw.slice(start).search(/\s/u);
  const end = relativeEnd === -1 ? raw.length : start + relativeEnd;
  return { start, end, text: raw.slice(start, end) };
}

/**
 * Read a raw cwd remainder as `<agent>:<cwd>`, `<agent>@<host>:<cwd>`, or
 * `@<host>:<cwd>`.
 *
 * A colon is the only marker:
 * - `./` always parses as a path.
 * - With `@` before `:`, `<host>` must be in `hosts` and `<agent>` (if
 *   present) must match the agent id format; existence on the target host is
 *   checked against that host's directory.
 * - Without `@`, `<agent>` must name a configured agent in `agents`.
 * - Anything else is a plain path.
 */
export function parseCoordinate(
  rawRemainder: string,
  agents: readonly string[],
  hosts: readonly string[] = [],
): ParsedCoordinate {
  const token = firstToken(rawRemainder);
  if (!token) return { agentId: null, host: null, cwd: rawRemainder };
  if (token.text.startsWith("./")) {
    return { agentId: null, host: null, cwd: rawRemainder };
  }
  const colon = token.text.indexOf(":");
  if (colon === -1) return { agentId: null, host: null, cwd: rawRemainder };
  const candidate = token.text.slice(0, colon);
  const cwd = rawRemainder.slice(token.start + colon + 1);
  const atIdx = candidate.indexOf("@");
  if (atIdx !== -1) {
    const agentPart = candidate.slice(0, atIdx);
    const hostPart = candidate.slice(atIdx + 1);
    if (
      !hostPart.includes("@") &&
      hosts.includes(hostPart) &&
      (agentPart === "" || AGENT_ID_PATTERN.test(agentPart))
    ) {
      return {
        agentId: agentPart || null,
        host: hostPart,
        cwd,
      };
    }
    return { agentId: null, host: null, cwd: rawRemainder };
  }
  if (!agents.includes(candidate)) {
    return { agentId: null, host: null, cwd: rawRemainder };
  }
  return {
    agentId: candidate,
    host: null,
    cwd,
  };
}

/** A settled coordinate resolved to the wire shape. Both entries state the
 *  directory, so the server never has to infer it from the request shape. */
export interface CoordinateTarget {
  agentId: string;
  cwd: string;
}

/**
 * Resolve a settled coordinate's suffix for a request.
 *
 * Fidelity boundary: interior bytes are the path and travel verbatim, while
 * leading/trailing whitespace is only the separator the user typed. The empty
 * suffix test runs on the trimmed value, so `copilot: ` and `copilot:` are the
 * same request. The parser itself still reports the raw text; trimming happens
 * here, after parsing and before the request.
 *
 * An empty suffix is the directory the submitting task runs in, the same thing a
 * create with no path at all does, so the agent is the only thing a bare
 * `copilot:` changes. `resolveCreateCwd("")` also probes that directory, like
 * any other path.
 */
export async function resolveCoordinateTarget(coordinate: {
  agentId: string;
  rawSuffix: string;
}): Promise<CoordinateTarget | { error: string }> {
  const resolved = await resolveCreateCwd(coordinate.rawSuffix.trim());
  if ("error" in resolved) return resolved;
  return { agentId: coordinate.agentId, cwd: resolved.cwd };
}

/**
 * Display form of a create cwd field. A settled coordinate keeps `<agent>:`
 * glued to its cwd (no space that could be read as a different pair); an
 * unsettled field is the plain path preview.
 *
 * An empty suffix previews the task directory, not a bare `<agent>:`, because
 * that is the directory both entries act in: a preview must never hide the
 * directory a submission chooses.
 */
export function previewCreateCwd(
  rawRemainder: string,
  agents: readonly string[],
  hosts: readonly string[] = [],
): string {
  const coordinate = parseCoordinate(rawRemainder, agents, hosts);
  if (coordinate.host !== null) {
    const prefix = `${coordinate.agentId ?? ""}@${coordinate.host}:`;
    const trimmed = coordinate.cwd.trim();
    if (trimmed === "") return prefix;
    return `${prefix}${foldCwdPath(trimmed)}`;
  }
  if (coordinate.agentId === null) return previewCwdDisplay(rawRemainder);
  return `${coordinate.agentId}:${previewCwdDisplay(coordinate.cwd)}`;
}

/**
 * The one-line rescue for an agent that is configured but would not start: name
 * the configured default, unless that is the agent that just failed. Nothing is
 * ranked by PATH presence — a command that exists can still fail to handshake
 * or authenticate, so a "more likely to work" candidate would be false
 * precision. The cwd is the raw task path and the line is plain copyable text.
 */
export function agentRescueCommand(
  failedAgentId: string | null,
  cwd: string,
): string | null {
  const fallback = getDefaultAgentId();
  if (fallback === null || fallback === failedAgentId) return null;
  return `/clear ${fallback}:${cwd}`;
}

/**
 * Report a create/clear failure. Only a start failure of a configured agent
 * carries a rescue line: an unknown agent has nothing to rescue to, and a
 * directory error is fixed by the path, not by another agent.
 */
export function taskAgentFailureLines(
  action: "create" | "clear",
  err: unknown,
  failedAgentId: string | null,
  /** Raw task cwd for the rescue line. Passed explicitly because a create
   *  failure is reported after the view was reset. */
  cwd: string | null,
): string[] {
  const detail = err instanceof Error ? err.message : String(err);
  const prefix =
    action === "create" ? "err: create failed" : "err: Failed to clear task";
  const lines = [`${prefix} — ${detail}`];
  if (
    err instanceof api.ApiError &&
    err.status === HTTP_STATUS.SERVICE_UNAVAILABLE
  ) {
    // The server names the agent it really tried: an inherited target can be
    // the default rather than the binding this client submitted against, and
    // rescuing onto the agent that just failed is the one wrong answer.
    const attempted = err.agentId ?? failedAgentId;
    const rescue = agentRescueCommand(attempted, cwd ?? "");
    if (rescue !== null) lines.push(rescue);
  }
  return lines;
}

/**
 * Render one preview field so a value can never be misread as a different
 * (title, cwd) pair. A value without a quote character keeps the plain
 * single-quote form byte for byte; a value containing `'` or `"` switches to a
 * JSON string (double quotes with `\"`/`\\` escapes) so the delimiters stay
 * unambiguous. Titles and cwds share this rendering.
 */
export function previewValue(value: string): string {
  if (!/['"]/.test(value)) return `'${value}'`;
  return JSON.stringify(value);
}

/**
 * Display form of a cwd preview field. Resolved against the abbreviated cwd
 * base so it stays `~/…`-styled; never touches the filesystem.
 */
export function previewCwdDisplay(rawCwd: string): string {
  const base = state.taskCwd ?? "";
  const displayBase = state.taskCwdDisplay ?? base;
  if (rawCwd === "") return displayBase;
  try {
    return foldCwdPath(resolveViewPath(rawCwd, displayBase || null));
  } catch {
    return rawCwd;
  }
}

export interface ResolveCreateCwdOptions {
  base?: string | null;
  address?: api.MachineAddress;
  crossHost?: string | null;
}

function formatCwdProbeError(rawCwd: string, err: unknown): string {
  if (err instanceof api.ApiError) {
    if (
      err.status === HTTP_STATUS.NOT_FOUND &&
      err.code === "task_not_routed"
    ) {
      return "source task is no longer reachable";
    }
    if (err.status === HTTP_STATUS.NOT_FOUND) {
      return `directory not found: '${rawCwd}'`;
    }
    return err.message;
  }
  const detail = err instanceof Error ? err.message : String(err);
  return `could not check directory '${rawCwd}': ${detail}`;
}

/**
 * Resolve a create/clear cwd to the path that must actually be sent, and
 * precheck that it exists as a directory on the target machine.
 */
export async function resolveCreateCwd(
  rawCwd: string,
  opts?: ResolveCreateCwdOptions,
): Promise<{ cwd: string } | { error: string }> {
  const base =
    opts?.base !== undefined ? (opts.base ?? "") : (state.taskCwd ?? "");
  let resolved: string;
  if (opts?.crossHost) {
    const trimmed = rawCwd.trim();
    if (isUnsupportedTildeUser(trimmed)) {
      return { error: "Unsupported ~user expansion" };
    }
    if (!isAbsoluteOrHomePath(trimmed)) {
      return {
        error: `Use an absolute path (/…) or home path (~/…) on @${opts.crossHost}`,
      };
    }
    resolved = foldCwdPath(trimmed);
  } else {
    try {
      resolved =
        rawCwd === ""
          ? base
          : foldCwdPath(resolveViewPath(rawCwd, base || null));
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }
  if (resolved === "") return { error: "No active task cwd" };
  try {
    const info = await api.getFileInfo(resolved, opts?.address);
    if (info.kind !== "dir") {
      return { error: `not a directory: '${rawCwd}'` };
    }
  } catch (err) {
    return { error: formatCwdProbeError(rawCwd, err) };
  }
  return { cwd: resolved };
}

/**
 * Whether the Task a create command was submitted in no longer exists. Called
 * after the cwd probe so a source Task deleted while the probe was pending
 * cannot trigger the destructive create reset. Only a definite absence counts:
 * any other failure returns false, so a transient list error never blocks a
 * valid create.
 */
export async function isSourceTaskMissing(
  sourceTaskId: string | null,
): Promise<boolean> {
  if (!sourceTaskId) return false;
  try {
    await api.getTask(sourceTaskId);
    return false;
  } catch (err) {
    return err instanceof api.ApiError && err.status === HTTP_STATUS.NOT_FOUND;
  }
}
