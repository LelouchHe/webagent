// Unified coordinate-input component shared by `/new`, `+`, and `/clear`.
//
// All three entry points share:
// - one `agent@host:cwd` parser (`parseCoordinate`),
// - one target-scoped data model keyed by `(sourceTaskId, targetHost, prefix)`,
// - one path completion model (recent paths when empty, live directory listing
//   once the user types a path),
// - one validation and precheck pipeline with captured submission context and
//   navigation/connection generation fences.
//
// Only `/clear` disables host hints/completion and rejects `@host` before
// submit; post-submit actions remain in each caller.

import * as api from "./api.ts";
import { HTTP_STATUS } from "../../src/http-status.ts";
import { agentHintRow } from "./agent-hint.ts";
import {
  coordinateLookupNeed,
  isAbsoluteOrHomePath,
  parseCoordinate,
  parsePartialHostCoordinate,
  previewCreateCwd,
  previewValue,
  resolveCreateCwd,
  type ParsedCoordinate,
} from "./create-command.ts";
import {
  foldCwdPath,
  resolveBrowseTarget,
  wantsHidden,
} from "./file-browser.ts";
import {
  errorsAsEmpty,
  isLiveError,
  onceSource,
  refreshingSource,
  type LiveSource,
  type LiveState,
} from "./live-source.ts";
import { formatLocalTime } from "./render.ts";
import type { Candidate } from "./slash-tree.ts";
import { state } from "./state.ts";

export type CoordinateMode = "new" | "plus" | "clear";

export interface PathItem {
  cwd: string;
  cwdDisplay: string;
  time: string;
}

export interface SubmissionContext {
  readonly sourceTaskId: string | null;
  readonly sourceCwd: string | null;
  readonly sourceCwdDisplay: string | null;
  readonly sourceAgentId: string | null;
  readonly taskSwitchGen: number;
  readonly connectionEpoch: number;
}

export function captureSubmissionContext(): SubmissionContext {
  return {
    sourceTaskId: state.taskId,
    sourceCwd: state.taskCwd,
    sourceCwdDisplay: state.taskCwdDisplay,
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

// --- Per-menu-scope target caches ---

const ownerAgentsSources = new Map<
  string,
  LiveSource<api.AgentDirectoryResponse>
>();
const ownerHostsSources = new Map<string, LiveSource<api.HostStatusEntry[]>>();
const targetHostAgentsSources = new Map<
  string,
  LiveSource<api.AgentDirectoryResponse>
>();
const recentPathsSources = new Map<string, LiveSource<PathItem[]>>();

/** Clear per-menu-session metadata caches (called when menu closes or in tests). */
export function resetCoordinateMenuScope(): void {
  ownerAgentsSources.clear();
  ownerHostsSources.clear();
  targetHostAgentsSources.clear();
}

/** Test seam: clear all caches including per-target recent paths. */
export function resetCoordinateSourcesForTest(): void {
  resetCoordinateMenuScope();
  recentPathsSources.clear();
}

function ownerAddress(sourceTaskId: string | null): api.MachineAddress {
  return sourceTaskId ? { at: sourceTaskId } : {};
}

function targetAddress(
  sourceTaskId: string | null,
  host: string | null,
): api.MachineAddress {
  return {
    ...(sourceTaskId ? { at: sourceTaskId } : {}),
    ...(host ? { host } : {}),
  };
}

function getOwnerAgentsSource(
  sourceTaskId: string | null,
): LiveSource<api.AgentDirectoryResponse> {
  const key = sourceTaskId ?? "";
  let src = ownerAgentsSources.get(key);
  if (!src) {
    src = onceSource(() => api.getAgents(ownerAddress(sourceTaskId)));
    ownerAgentsSources.set(key, src);
  }
  return src;
}

function getOwnerHostsSource(
  sourceTaskId: string | null,
): LiveSource<api.HostStatusEntry[]> {
  const key = sourceTaskId ?? "";
  let src = ownerHostsSources.get(key);
  if (!src) {
    src = onceSource(() => api.getHosts(ownerAddress(sourceTaskId)));
    ownerHostsSources.set(key, src);
  }
  return src;
}

function getTargetHostAgentsSource(
  sourceTaskId: string | null,
  host: string,
): LiveSource<api.AgentDirectoryResponse> {
  const key = `${sourceTaskId ?? ""}\0${host}`;
  let src = targetHostAgentsSources.get(key);
  if (!src) {
    src = onceSource(() => api.getAgents(targetAddress(sourceTaskId, host)));
    targetHostAgentsSources.set(key, src);
  }
  return src;
}

function getRecentPathsSource(
  sourceTaskId: string | null,
  host: string | null,
): LiveSource<PathItem[]> {
  const key = `${sourceTaskId ?? ""}\0${host ?? ""}`;
  let src = recentPathsSources.get(key);
  if (!src) {
    const addr = targetAddress(sourceTaskId, host);
    src = refreshingSource(async () => {
      const data = await api.getRecentPaths(state.recentPathsLimit || 10, addr);
      return data.map((p) => ({
        cwd: p.cwd,
        cwdDisplay: p.cwdDisplay ?? p.cwd,
        time: formatLocalTime(p.lastUsedAt),
      }));
    });
    recentPathsSources.set(key, src);
  }
  return src;
}

function readAgentIds(
  stateVal: LiveState<api.AgentDirectoryResponse>,
): string[] {
  if (
    stateVal === "loading" ||
    isLiveError(stateVal) ||
    !Array.isArray(stateVal.agents)
  ) {
    return [];
  }
  return stateVal.agents.map((a) => a.id);
}

function readHostEntries(
  stateVal: LiveState<api.HostStatusEntry[]>,
): api.HostStatusEntry[] {
  if (
    stateVal === "loading" ||
    isLiveError(stateVal) ||
    !Array.isArray(stateVal)
  ) {
    return [];
  }
  return stateVal;
}

// --- Target directory completion ---

async function listTargetDirectories(opts: {
  rawPath: string;
  base: string | null;
  address: api.MachineAddress;
  crossHost: string | null;
  fillPrefix: string;
  coordPrefix: string;
}): Promise<Candidate[]> {
  const { rawPath, base, address, crossHost, fillPrefix, coordPrefix } = opts;
  const trimmed = rawPath.trim();
  if (crossHost && !isAbsoluteOrHomePath(trimmed)) {
    return [];
  }

  let directory: string;
  let filter: string;
  try {
    ({ directory, filter } = resolveBrowseTarget(
      trimmed,
      crossHost ? null : base,
    ));
  } catch {
    return [];
  }

  let entries: api.FileListEntry[];
  try {
    entries = (
      await api.listFiles(directory, {
        includeHidden: wantsHidden(filter),
        ...address,
      })
    ).entries;
  } catch {
    return [];
  }

  const lastSep = rawPath.lastIndexOf("/");
  const completedPrefix = lastSep >= 0 ? rawPath.slice(0, lastSep + 1) : "";

  return entries
    .filter(
      (e) =>
        e.kind === "dir" &&
        (filter === "" ||
          e.name.toLowerCase().startsWith(filter.toLowerCase())),
    )
    .map((entry) => {
      const rowPath = `${completedPrefix}${entry.name}/`;
      return {
        spec: {
          primary: entry.name,
          key: rowPath,
          fill: `${fillPrefix}${coordPrefix}${rowPath}`,
          continueOnFill: true,
        },
        prefix: "",
        kind: "data" as const,
      };
    });
}

// --- Unified menu candidate builder ---

export interface CoordinateMenuOptions {
  readonly mode: CoordinateMode;
  /** Prefix placed before coordinate in fill strings (e.g. `"/new "`, `"/clear "`, `"+title "`). */
  readonly fillPrefix: string;
  /** Raw argument text after command/title separator. */
  readonly rawField: string;
  /** Only for `+`: task title. */
  readonly title?: string;
  /** Action submit callback (Enter and action row share this). */
  readonly onSubmit: (rawField: string) => void | Promise<void>;
}

function buildActionRow(
  opts: CoordinateMenuOptions,
  ownerAgents: readonly string[],
  ownerHosts: readonly string[],
): Candidate | null {
  const trimmed = opts.rawField.trim();
  if (opts.mode === "clear") {
    if (!trimmed) return null;
    const preview = previewCreateCwd(trimmed, ownerAgents, ownerHosts);
    return {
      spec: {
        primary: `clear and start at ${previewValue(preview)}`,
        fill: `${opts.fillPrefix}${opts.rawField}`,
        onSelect: () => opts.onSubmit(opts.rawField),
      },
      prefix: "\u21b5",
      kind: "freeform",
    };
  }
  if (opts.mode === "new") {
    const preview = trimmed
      ? previewCreateCwd(trimmed, ownerAgents, ownerHosts)
      : "";
    return {
      spec: {
        primary: trimmed
          ? `create task at ${previewValue(preview)}`
          : "create task",
        fill: `${opts.fillPrefix}${opts.rawField}`,
        onSelect: () => opts.onSubmit(opts.rawField),
      },
      prefix: "\u21b5",
      kind: "freeform",
    };
  }
  const title = opts.title ?? "";
  const preview = trimmed
    ? previewCreateCwd(trimmed, ownerAgents, ownerHosts)
    : "";
  return {
    spec: {
      primary: trimmed
        ? `create ${previewValue(title)} at ${previewValue(preview)}`
        : `create ${previewValue(title)}`,
      fill: `${opts.fillPrefix}${opts.rawField}`,
      onSelect: () => opts.onSubmit(opts.rawField),
    },
    prefix: "\u21b5",
    kind: "freeform",
  };
}

function hostSecondaryLabel(
  hostEntry: api.HostStatusEntry,
  probeState: LiveState<api.AgentDirectoryResponse>,
  requestedAgent: string | null,
): string {
  if (hostEntry.state === "unreachable" || isLiveError(probeState)) {
    return "unreachable";
  }
  if (probeState === "loading") return "checking…";
  const ids = Array.isArray(probeState.agents)
    ? probeState.agents.map((a) => a.id)
    : [];
  if (requestedAgent !== null && !ids.includes(requestedAgent)) {
    return `no ${requestedAgent} · has: ${ids.join(", ") || "none"}`;
  }
  return ids.join(", ");
}

function settledHostWarningRow(
  coord: ParsedCoordinate,
  mode: CoordinateMode,
  probeState: LiveState<api.AgentDirectoryResponse> | null,
): Candidate | null {
  if (coord.host === null) return null;
  if (mode === "clear") {
    return {
      spec: {
        primary: "/clear does not support @host — use /new agent@host:",
      },
      prefix: "",
      kind: "placeholder",
    };
  }
  if (probeState && isLiveError(probeState)) {
    return {
      spec: { primary: `host "${coord.host}" is unreachable` },
      prefix: "",
      kind: "placeholder",
    };
  }
  if (probeState && probeState !== "loading") {
    const ids = Array.isArray(probeState.agents)
      ? probeState.agents.map((a) => a.id)
      : [];
    if (coord.agentId !== null && !ids.includes(coord.agentId)) {
      return {
        spec: {
          primary: `host "${coord.host}" has no agent "${coord.agentId}" (has: ${ids.join(", ") || "none"})`,
        },
        prefix: "",
        kind: "placeholder",
      };
    }
    if (coord.agentId === null && !probeState.defaultAgentId) {
      return {
        spec: { primary: `host "${coord.host}" has no default agent` },
        prefix: "",
        kind: "placeholder",
      };
    }
  }
  const trimmedPath = coord.cwd.trim();
  if (trimmedPath !== "" && !isAbsoluteOrHomePath(trimmedPath)) {
    return {
      spec: {
        primary: `use /… or ~/… on @${coord.host}`,
      },
      prefix: "",
      kind: "placeholder",
    };
  }
  return null;
}

function buildRecentPathRows(opts: {
  mode: CoordinateMode;
  recents: PathItem[];
  sourceCwd: string | null;
  sourceCwdDisplay: string | null;
  isCrossHost: boolean;
  fillPrefix: string;
  coordPrefix: string;
  onSubmit: (rawField: string) => void | Promise<void>;
}): Candidate[] {
  const {
    mode,
    recents,
    sourceCwd,
    sourceCwdDisplay,
    isCrossHost,
    fillPrefix,
    coordPrefix,
    onSubmit,
  } = opts;
  const rows: Candidate[] = [];
  const base = !isCrossHost && mode !== "clear" && sourceCwd ? sourceCwd : "";
  const primaryPrefix = mode === "plus" ? "" : coordPrefix;
  if (base) {
    const display = sourceCwdDisplay ?? base;
    rows.push({
      spec: {
        primary: `${primaryPrefix}${display}`,
        key: base,
        current: true,
        fill: `${fillPrefix}${coordPrefix}${display}`,
        ...(mode === "plus"
          ? { continueOnFill: true }
          : { onSelect: () => onSubmit(`${coordPrefix}${base}`) }),
      },
      prefix: "*",
      kind: "data",
    });
  }
  for (const p of recents) {
    if (base !== "" && p.cwd.toLowerCase() === base.toLowerCase()) continue;
    const isCurrent =
      !isCrossHost &&
      sourceCwd !== null &&
      p.cwd.toLowerCase() === sourceCwd.toLowerCase();
    rows.push({
      spec: {
        primary: `${primaryPrefix}${p.cwdDisplay}`,
        key: p.cwd,
        current: isCurrent,
        fill: `${fillPrefix}${coordPrefix}${p.cwdDisplay}`,
        ...(mode === "plus"
          ? { continueOnFill: true }
          : { onSelect: () => onSubmit(`${coordPrefix}${p.cwd}`) }),
      },
      prefix: isCurrent ? "*" : "",
      kind: "data",
    });
  }
  return rows;
}

/**
 * Build the reactive `Candidate[]` list for `/new`, `+`, or `/clear`.
 *
 * Watches owner metadata (`agents?at=T`, and `hosts?at=T` for `/new` and `+`),
 * plus either host completion probes or the target machine's path completion
 * source (recent paths when empty, live directories when a path prefix is
 * typed). Tears down all inner subscriptions whenever the menu scope ends.
 */
export function buildCoordinateMenuCandidates(
  opts: CoordinateMenuOptions,
): LiveSource<Candidate[]> {
  const sourceTaskId = state.taskId;
  const sourceCwd = state.taskCwd;
  const sourceCwdDisplay = state.taskCwdDisplay;
  const allowHost = opts.mode !== "clear";

  const agentsSrc = getOwnerAgentsSource(sourceTaskId);
  const hostsSrc = allowHost ? getOwnerHostsSource(sourceTaskId) : null;

  // Dynamic inner sources keyed by current resolved target, torn down cleanly.
  let dynamicUnsubs: Array<() => void> = [];
  let pathSourceKey: string | null = null;
  let pathSource: LiveSource<Candidate[]> | null = null;
  let watchedPathSource: LiveSource<Candidate[]> | null = null;
  const watchedProbes = new Set<string>();
  const listeners = new Set<() => void>();

  const notify = (): void => {
    for (const fn of [...listeners]) fn();
  };

  const ensureHostProbe = (
    host: string,
  ): LiveSource<api.AgentDirectoryResponse> => {
    const src = getTargetHostAgentsSource(sourceTaskId, host);
    if (listeners.size > 0 && !watchedProbes.has(host)) {
      watchedProbes.add(host);
      dynamicUnsubs.push(src.watch(notify));
    }
    return src;
  };

  const ensurePathSource = (
    coord: ParsedCoordinate,
    coordPrefix: string,
    pathInput: string,
  ): LiveSource<Candidate[]> => {
    const key = `${sourceTaskId ?? ""}\0${coord.host ?? ""}\0${coordPrefix}\0${pathInput}`;
    if (!pathSource || pathSourceKey !== key) {
      pathSourceKey = key;
      if (pathInput === "") {
        const recentsSrc = errorsAsEmpty(
          getRecentPathsSource(sourceTaskId, coord.host),
        );
        pathSource = {
          read(): LiveState<Candidate[]> {
            const val = recentsSrc.read();
            if (val === "loading" || isLiveError(val)) return val;
            return buildRecentPathRows({
              mode: opts.mode,
              recents: val,
              sourceCwd,
              sourceCwdDisplay,
              isCrossHost: coord.host !== null,
              fillPrefix: opts.fillPrefix,
              coordPrefix,
              onSubmit: opts.onSubmit,
            });
          },
          watch: (cb) => recentsSrc.watch(cb),
        };
      } else {
        pathSource = onceSource(() =>
          listTargetDirectories({
            rawPath: pathInput,
            base: sourceCwd,
            address: targetAddress(sourceTaskId, coord.host),
            crossHost: coord.host,
            fillPrefix: opts.fillPrefix,
            coordPrefix,
          }),
        );
      }
    }
    if (listeners.size > 0 && watchedPathSource !== pathSource) {
      watchedPathSource = pathSource;
      dynamicUnsubs.push(pathSource.watch(notify));
    }
    return pathSource;
  };

  const buildHostRows = (
    hostEntries: api.HostStatusEntry[],
    partialHost: { agentId: string | null; hostQuery: string },
    out: Candidate[],
  ): Candidate[] => {
    const q = partialHost.hostQuery.toLowerCase();
    const matching = hostEntries.filter((h) =>
      h.name.toLowerCase().includes(q),
    );
    if (matching.length === 0) return out;
    if (out.length > 0) {
      out.push({ spec: { primary: "" }, prefix: "", kind: "separator" });
    }
    for (const h of matching) {
      const probe = ensureHostProbe(h.name);
      const secondary = hostSecondaryLabel(
        h,
        probe.read(),
        partialHost.agentId,
      );
      const prefix = `${partialHost.agentId ?? ""}@${h.name}:`;
      out.push({
        spec: {
          primary: h.name,
          secondary,
          key: `host:${h.name}`,
          fill: `${opts.fillPrefix}${prefix}`,
          continueOnFill: true,
        },
        prefix: "",
        kind: "data",
      });
    }
    return out;
  };

  const appendPathAndHint = (
    out: Candidate[],
    coord: ParsedCoordinate,
    ownerAgents: string[],
    ownerHosts: string[],
    rowsState: LiveState<Candidate[]>,
    probeState: LiveState<api.AgentDirectoryResponse> | null,
  ): Candidate[] => {
    if (Array.isArray(rowsState) && rowsState.length > 0) {
      if (out.length > 0) {
        out.push({ spec: { primary: "" }, prefix: "", kind: "separator" });
      }
      out.push(...rowsState);
    } else if (
      Array.isArray(rowsState) &&
      rowsState.length === 0 &&
      out.length === 0
    ) {
      out.push({
        spec: { primary: "(none)" },
        prefix: "",
        kind: "placeholder",
      });
      return out;
    }

    const warning = settledHostWarningRow(coord, opts.mode, probeState);
    if (warning) {
      out.push(warning);
    } else {
      const hint = agentHintRow(
        opts.rawField,
        ownerAgents,
        state.taskAgentId,
        allowHost ? ownerHosts : [],
      );
      if (hint) out.push(hint);
    }
    return out;
  };

  const read = (): LiveState<Candidate[]> => {
    const ownerAgents = readAgentIds(agentsSrc.read());
    const hostEntries = hostsSrc ? readHostEntries(hostsSrc.read()) : [];
    const ownerHosts = hostEntries.map((h) => h.name);

    const out: Candidate[] = [];
    const actionRow = buildActionRow(opts, ownerAgents, ownerHosts);
    if (actionRow) out.push(actionRow);

    const partialHost = allowHost
      ? parsePartialHostCoordinate(opts.rawField)
      : null;
    if (partialHost && hostEntries.length > 0) {
      return buildHostRows(hostEntries, partialHost, out);
    }

    const coord = parseCoordinate(opts.rawField, ownerAgents, ownerHosts);
    const coordPrefix =
      coord.host !== null
        ? `${coord.agentId ?? ""}@${coord.host}:`
        : coord.agentId !== null
          ? `${coord.agentId}:`
          : "";
    const pathInput =
      coord.agentId !== null || coord.host !== null
        ? coord.cwd
        : opts.rawField.trim();

    const probeState =
      allowHost && coord.host !== null
        ? ensureHostProbe(coord.host).read()
        : null;

    const rowsState = ensurePathSource(coord, coordPrefix, pathInput).read();
    return appendPathAndHint(
      out,
      coord,
      ownerAgents,
      ownerHosts,
      rowsState,
      probeState,
    );
  };

  return {
    read,
    watch(onChange) {
      listeners.add(onChange);
      const baseUnsubs: Array<() => void> = [agentsSrc.watch(notify)];
      if (hostsSrc) baseUnsubs.push(hostsSrc.watch(notify));
      // Trigger initial dynamic subscriptions based on current read
      read();
      return () => {
        listeners.delete(onChange);
        for (const u of baseUnsubs) u();
        if (listeners.size === 0) {
          for (const u of dynamicUnsubs) u();
          dynamicUnsubs = [];
          watchedPathSource = null;
          watchedProbes.clear();
        }
      };
    },
  };
}

// --- Unified validation & submission pipeline ---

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

  // Only wait for N's agents or hosts when a `xxx:` prefix needs disambiguation.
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

  // Ensure folded path matches what resolveCreateCwd checked
  return {
    kind: "ok",
    agentId: coord.agentId,
    host: null,
    cwd: foldCwdPath(checked.cwd),
    explicitPath: rawPath !== "",
  };
}
