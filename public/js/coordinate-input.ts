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
import { agentHintRow } from "./agent-hint.ts";
import {
  coordinateLookupNeed,
  isAbsoluteOrHomePath,
  parseCoordinate,
  parsePartialHostCoordinate,
  previewCreateCwd,
  previewValue,
  type ParsedCoordinate,
} from "./create-command.ts";
import { resolveBrowseTarget, wantsHidden } from "./file-browser.ts";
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
import {
  ownerAddress,
  targetAddress,
  type CoordinateMode,
} from "./coordinate-submit.ts";

export {
  captureSubmissionContext,
  isConnCurrent,
  isNavCurrent,
  resolveCoordinateSubmission,
  type CoordinateMode,
  type CoordinateSubmissionOutcome,
  type SubmissionContext,
} from "./coordinate-submit.ts";

export interface PathItem {
  cwd: string;
  cwdDisplay: string;
  time: string;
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
      const data = await api.getRecentPaths(state.recentPathsLimit, addr);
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

function placeholderRow(primary: string): Candidate {
  return { spec: { primary }, prefix: "", kind: "placeholder" };
}

function separatorRow(): Candidate {
  return { spec: { primary: "" }, prefix: "", kind: "separator" };
}

function settledHostWarningRow(
  coord: ParsedCoordinate,
  probeState: LiveState<api.AgentDirectoryResponse> | null,
): Candidate | null {
  if (coord.host === null) return null;
  if (probeState && isLiveError(probeState)) {
    return placeholderRow(`host "${coord.host}" is unreachable`);
  }
  if (probeState && probeState !== "loading") {
    const ids = Array.isArray(probeState.agents)
      ? probeState.agents.map((a) => a.id)
      : [];
    if (coord.agentId !== null && !ids.includes(coord.agentId)) {
      return placeholderRow(
        `host "${coord.host}" has no agent "${coord.agentId}" (has: ${ids.join(", ") || "none"})`,
      );
    }
    if (coord.agentId === null && !probeState.defaultAgentId) {
      return placeholderRow(`host "${coord.host}" has no default agent`);
    }
  }
  const trimmedPath = coord.cwd.trim();
  if (trimmedPath !== "" && !isAbsoluteOrHomePath(trimmedPath)) {
    return placeholderRow(`use /… or ~/… on @${coord.host}`);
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
  let probeUnsubs: Array<() => void> = [];
  let pathSourceKey: string | null = null;
  let pathSource: LiveSource<Candidate[]> | null = null;
  let watchedPathSource: LiveSource<Candidate[]> | null = null;
  let pathUnsub: (() => void) | null = null;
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
      probeUnsubs.push(src.watch(notify));
    }
    return src;
  };

  const releasePathWatch = (): void => {
    if (pathUnsub) {
      pathUnsub();
      pathUnsub = null;
    }
    watchedPathSource = null;
  };

  const ensurePathSource = (
    coord: ParsedCoordinate,
    coordPrefix: string,
    pathInput: string,
  ): LiveSource<Candidate[]> => {
    const key = `${sourceTaskId ?? ""}\0${coord.host ?? ""}\0${coordPrefix}\0${pathInput}`;
    if (!pathSource || pathSourceKey !== key) {
      releasePathWatch();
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
      releasePathWatch();
      watchedPathSource = pathSource;
      pathUnsub = pathSource.watch(notify);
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
    const warning = settledHostWarningRow(coord, probeState);
    if (rowsState === "loading") {
      if (out.length > 0) out.push(separatorRow());
      out.push(placeholderRow("(loading...)"));
      if (warning) out.push(warning);
      return out;
    }
    if (Array.isArray(rowsState) && rowsState.length > 0) {
      if (out.length > 0) out.push(separatorRow());
      out.push(...rowsState);
    } else if (
      Array.isArray(rowsState) &&
      rowsState.length === 0 &&
      out.length === 0
    ) {
      out.push(placeholderRow("(none)"));
      if (warning) out.push(warning);
      return out;
    }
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
    const agentsState = agentsSrc.read();
    const hostsState = hostsSrc ? hostsSrc.read() : null;
    const ownerAgents = readAgentIds(agentsState);
    const hostEntries = hostsState ? readHostEntries(hostsState) : [];
    const ownerHosts = hostEntries.map((h) => h.name);

    const out: Candidate[] = [];
    const actionRow = buildActionRow(opts, ownerAgents, ownerHosts);
    if (actionRow) out.push(actionRow);

    const partialHost = allowHost
      ? parsePartialHostCoordinate(opts.rawField)
      : null;
    if (partialHost) {
      if (hostsState === "loading") {
        releasePathWatch();
        return appendPathAndHint(
          out,
          { agentId: null, host: null, cwd: opts.rawField },
          ownerAgents,
          ownerHosts,
          "loading",
          null,
        );
      }
      if (hostEntries.length > 0) {
        releasePathWatch();
        return buildHostRows(hostEntries, partialHost, out);
      }
    }

    // Wait for disambiguating metadata before choosing the path source so a
    // pasted `@peer:/repo/` or `agent:/repo/` never lists files on the owner.
    const need = coordinateLookupNeed(opts.rawField);
    if (
      (need === "hosts" && hostsState === "loading") ||
      (need === "agents" && agentsState === "loading")
    ) {
      releasePathWatch();
      return appendPathAndHint(
        out,
        { agentId: null, host: null, cwd: opts.rawField },
        ownerAgents,
        ownerHosts,
        "loading",
        null,
      );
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
          releasePathWatch();
          for (const u of probeUnsubs) u();
          probeUnsubs = [];
          watchedProbes.clear();
        }
      };
    },
  };
}
