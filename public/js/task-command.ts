// Task-target command parsing and execution for `+` (create) and `@` (message).
//
// These commands are intentionally *not* slash commands: they address tasks and
// filesystem paths by shell-style quoted words, which `src/task-path.ts parses.
// The frontend resolves paths, builds the autocomplete candidates, and submits
// structured intents (`createTask`, `sendCollaborationMessage`); the server
// remains the authority for validation and delivery.

import {
  parseTaskCommand,
  parseTaskPath,
  TaskPathParseError,
  type TaskPath,
} from "../../src/task-path.ts";
import { previewValue, taskAgentFailureLines } from "./create-command.ts";
import {
  buildCoordinateMenuCandidates,
  captureSubmissionContext,
  isConnCurrent,
  resolveCoordinateSubmission,
} from "./coordinate-input.ts";
import {
  compareTaskNodes,
  createNeighborhoodSource,
  formatNodeTargetPath,
  getNeighborhoodChildrenAtPath,
  getNeighborhoodLocalScope,
  loadTaskNeighborhood,
  resetArchivedTaskTreeCacheForTest,
  resolveNeighborhoodPathNodes,
  statusLabel,
  taskNodeName,
  type TaskNeighborhood,
  type TaskNode,
} from "./task-neighborhood.ts";
import { deriveLive, type LiveSource } from "./live-source.ts";
import { setInputValue, state } from "./state.ts";
import { switchToTask } from "./task-navigation.ts";
import { isTaskCommand } from "./input-command.ts";
import { addSystem } from "./render.ts";

/** Test seam: a cold archived-tree cache between test cases. */
export function resetArchivedTaskListSourceForTest(): void {
  resetArchivedTaskTreeCacheForTest();
}
import * as api from "./api.ts";
import type { Candidate } from "./slash-tree.ts";
import { quoteShellWord } from "../../src/shared/task-reference.ts";

export function canSubmitTaskCommandWhileBusy(text: string): boolean {
  return isTaskCommand(text);
}

export { isTaskCommand };

// --- candidate builders ---

interface CreateCandidateArgs {
  marker: string;
  targetPath: string;
  remainder: string;
  primary: string;
  /** Producer identity for a live repaint (the target task). */
  key?: string;
  path?: string;
  pathSecondary?: string;
  /** Short L1 annotation (e.g. the family relation for @ rows). */
  secondary?: string;
  /** Alternate action hint shown only while the row is selected. */
  selectedSecondary?: string;
  /** Prefix used for expandable target rows. */
  prefix?: Candidate["prefix"];
  /** Rows without onSelect complete via fill on click instead of executing. */
  onSelect?: () => void | Promise<void>;
}

function makeCandidate(args: CreateCandidateArgs): Candidate {
  // Target rows complete only the path. A following space is an explicit
  // user choice to start a message body, so the picker remains available for
  // further path suggestions after Tab or Click.
  const fill = args.remainder
    ? `${args.marker}${args.targetPath} ${args.remainder}`
    : `${args.marker}${args.targetPath}`;
  return {
    spec: {
      primary: args.primary,
      key: args.key,
      secondary: args.secondary,
      selectedSecondary: args.selectedSecondary,
      fill,
      continueOnFill: true,
      onSelect: args.onSelect,
    },
    prefix: args.prefix ?? "",
    kind: "data",
  };
}

function makeNavigationCandidate(args: {
  marker: string;
  targetPath: string;
  primary: string;
  secondary?: string;
  selectedSecondary?: string;
  taskId: string;
  prefix?: Candidate["prefix"];
}): Candidate {
  return {
    spec: {
      primary: args.primary,
      key: args.taskId,
      secondary: args.secondary,
      selectedSecondary: args.selectedSecondary,
      fill: `${args.marker}${args.targetPath}`,
      onSelect: async () => {
        try {
          await switchToTask(args.taskId);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          addSystem(`err: navigation failed — ${message}`);
        }
      },
    },
    prefix: args.prefix ?? "",
    kind: "data",
  };
}

/**
 * Build slash-menu candidates for the current `+` or `@` input.
 *
 * Returns an empty array when the input is not a task command or the parser
 * rejects it; the caller decides whether to hide the menu. `@` target rows come
 * back as a live source over the shared task list. `+` rows are a live source
 * when no cwd is typed yet, and a promise for a typed directory prefix, whose
 * listing is never cached.
 */
export function buildTaskCommandCandidates(
  text: string,
): Candidate[] | LiveSource<Candidate[]> {
  if (!isTaskCommand(text)) return [];

  let parsed;
  try {
    parsed = parseTaskCommand(text);
  } catch (err) {
    if (err instanceof TaskPathParseError) {
      return [
        {
          spec: { primary: `(${err.message})` },
          prefix: "",
          kind: "placeholder",
        },
      ];
    }
    throw err;
  }

  // `+` owns its whole surface: the first word is the title and the rest is
  // the cwd, so it never falls through to the `@` message/body handling.
  if (parsed.marker === "+") {
    return buildCreateCandidates(parsed);
  }

  // Once a target is followed by whitespace, keep the compact action hint in
  // the same prefix vocabulary as the candidate rows.
  if (parsed.remainder !== "") {
    if (parsed.target === "" || parsed.remainder.trim() !== "") return [];
    if (parsed.path.trailingSlash) {
      return [
        {
          spec: { primary: "browse · remove / to select this Task" },
          prefix: "›",
          kind: "placeholder",
        },
      ];
    }
    // Only a parent or direct child can receive a message; any other target
    // is navigation, so the hint must not promise a send that Enter refuses.
    return deriveLive(
      createNeighborhoodSource(state.taskId, parsed.path, false),
      (neighborhood) => {
        const targets = resolveMessageTargets(neighborhood, parsed.path);
        if (targets.length !== 1) return [];
        const scopeIds = new Set(
          getNeighborhoodLocalScope(neighborhood).map((n) => n.id),
        );
        const sendable = scopeIds.has(targets[0].id);
        return [
          {
            spec: {
              primary: !sendable
                ? "navigation only · Enter opens this Task"
                : parsed.marker === "@!"
                  ? "type message to force-send"
                  : "type message to send",
            },
            prefix: "↵",
            kind: "placeholder",
          },
        ];
      },
    );
  }

  return deriveLive(
    createNeighborhoodSource(state.taskId, parsed.path),
    (neighborhood) => buildMessageCandidates(parsed, neighborhood),
  );
}

/** Hint for a bare `+`: there is no title to create with yet. */
function bareCreateCandidates(): Candidate[] {
  return [
    {
      spec: { primary: "create task · type a title" },
      prefix: "",
      kind: "placeholder",
    },
  ];
}

function buildCreateCandidates(parsed: {
  marker: string;
  target: string;
  remainder: string;
}): Candidate[] | LiveSource<Candidate[]> {
  const title = parsed.target;
  if (title.trim() === "") return bareCreateCandidates();

  // A `/` in the title would make the Task unreachable through the `@` path
  // grammar, so the picker reports it instead of previewing a create.
  if (title.includes("/")) {
    return [
      {
        spec: { primary: "(task title cannot contain '/')" },
        prefix: "",
        kind: "placeholder",
      },
    ];
  }
  if (title === "." || title === "..") {
    return [
      {
        spec: { primary: "(task title cannot be '.' or '..')" },
        prefix: "",
        kind: "placeholder",
      },
    ];
  }

  // The cwd field only exists once the separating space has been typed.
  if (parsed.remainder === "") {
    return [
      {
        spec: {
          primary: `create ${previewValue(title)}`,
          fill: `+${quoteShellWord(title)}`,
          onSelect: () => executeCreateTask(title, ""),
        },
        prefix: "\u21b5",
        kind: "freeform",
      },
    ];
  }

  const rawCwd = parsed.remainder.replace(/^\s+/u, "");
  return buildCoordinateMenuCandidates({
    mode: "plus",
    fillPrefix: `+${quoteShellWord(title)} `,
    rawField: rawCwd,
    title,
    onSubmit: (field) => executeCreateTask(title, ` ${field}`),
  });
}

/** Resolve one submitted @ target using the full Task path semantics. */
function resolveMessageTargets(
  neighborhood: TaskNeighborhood,
  path: TaskPath,
): TaskNode[] {
  if (path.segments.length === 0) return [];
  return resolveNeighborhoodPathNodes(neighborhood, path, true);
}

function addTaskTargetEntry(args: {
  candidates: Candidate[];
  node: TaskNode;
  targetPath: string;
  primary: string;
  marker: string;
  scopeIds: Set<string>;
  /** Parent targets always complete the path; Enter performs navigation. */
  forceCompletion?: boolean;
}): void {
  const expandable =
    args.node.children.length > 0 &&
    args.primary !== ".." &&
    args.primary !== ".";
  const displayPrimary = expandable ? `${args.primary}/` : args.primary;
  const prefix: Candidate["prefix"] = expandable ? "›" : "";
  const inScope = args.scopeIds.has(args.node.id);
  // Expandable rows always browse on click so the user can drill into
  // children regardless of message scope; scope only enables sending.
  if (inScope || args.forceCompletion || expandable) {
    args.candidates.push(
      makeCandidate({
        marker: args.marker,
        targetPath: args.targetPath,
        remainder: "",
        primary: displayPrimary,
        key: args.node.id,
        secondary: statusLabel(args.node),
        selectedSecondary: inScope ? "type message to send" : undefined,
        prefix,
      }),
    );
  } else {
    args.candidates.push(
      makeNavigationCandidate({
        marker: args.marker,
        targetPath: args.targetPath,
        primary: displayPrimary,
        secondary: statusLabel(args.node),
        taskId: args.node.id,
        prefix,
      }),
    );
  }
}

function addDirectoryEntries(args: {
  absolute: boolean;
  candidates: Candidate[];
  directory: TaskNode;
  marker: string;
  neighborhood: TaskNeighborhood;
  scopeIds: Set<string>;
}): void {
  for (const node of [...args.directory.children].sort(compareTaskNodes)) {
    addTaskTargetEntry({
      candidates: args.candidates,
      node,
      targetPath: formatNodeTargetPath(node, args.neighborhood, args.absolute),
      primary: taskNodeName(node),
      marker: args.marker,
      scopeIds: args.scopeIds,
    });
  }
}

function addNavigateCommand(args: {
  absolute: boolean;
  candidates: Candidate[];
  target: TaskNode;
  neighborhood: TaskNeighborhood;
  marker: string;
  scopeIds: Set<string>;
}): void {
  const fullPath = formatNodeTargetPath(
    args.target,
    args.neighborhood,
    args.absolute,
  );
  const targetPath = fullPath === "/" ? "/." : fullPath;
  args.candidates.push(
    makeNavigationCandidate({
      marker: args.marker,
      targetPath,
      primary: "navigate",
      selectedSecondary: args.scopeIds.has(args.target.id)
        ? "or send a message"
        : undefined,
      taskId: args.target.id,
      prefix: "↵",
    }),
  );
}

function addParentTargetEntry(args: {
  absolute: boolean;
  candidates: Candidate[];
  directory: TaskNode;
  neighborhood: TaskNeighborhood;
  marker: string;
  scopeIds: Set<string>;
}): void {
  if (!args.directory.parentId) return;
  const parent = args.neighborhood.map.get(args.directory.parentId);
  if (!parent) {
    args.candidates.push({
      spec: { primary: ".. (parent unavailable)" },
      prefix: "",
      kind: "placeholder",
    });
    return;
  }
  const parentPath = formatNodeTargetPath(
    parent,
    args.neighborhood,
    args.absolute,
  );
  addTaskTargetEntry({
    candidates: args.candidates,
    node: parent,
    targetPath: parentPath === "/" ? "/." : parentPath,
    primary: "..",
    marker: args.marker,
    scopeIds: args.scopeIds,
    forceCompletion: true,
  });
}

function addTaskContextEntries(args: {
  absolute: boolean;
  candidates: Candidate[];
  directory: TaskNode;
  neighborhood: TaskNeighborhood;
  marker: string;
  scopeIds: Set<string>;
}): void {
  addNavigateCommand({
    absolute: args.absolute,
    candidates: args.candidates,
    target: args.directory,
    neighborhood: args.neighborhood,
    marker: args.marker,
    scopeIds: args.scopeIds,
  });
  addParentTargetEntry({
    absolute: args.absolute,
    candidates: args.candidates,
    directory: args.directory,
    neighborhood: args.neighborhood,
    marker: args.marker,
    scopeIds: args.scopeIds,
  });
  addDirectoryEntries({
    absolute: args.absolute,
    candidates: args.candidates,
    directory: args.directory,
    marker: args.marker,
    neighborhood: args.neighborhood,
    scopeIds: args.scopeIds,
  });
}

function buildMessageCandidates(
  parsed: {
    marker: string;
    target: string;
    path: TaskPath;
    remainder: string;
  },
  neighborhood: TaskNeighborhood,
): Candidate[] {
  if (!state.taskId) return [];
  const start = parsed.path.absolute
    ? neighborhood.absoluteRoot
    : neighborhood.current;
  if (!start) return [];
  const scopeIds = new Set(
    getNeighborhoodLocalScope(neighborhood).map((n) => n.id),
  );

  const candidates: Candidate[] = [];
  if (parsed.path.trailingSlash) {
    const browsed = getNeighborhoodChildrenAtPath(neighborhood, parsed.path);
    if (!browsed) return [];
    addParentTargetEntry({
      absolute: parsed.path.absolute,
      candidates,
      directory: browsed.directory,
      neighborhood,
      marker: parsed.marker,
      scopeIds,
    });
    addDirectoryEntries({
      absolute: parsed.path.absolute,
      candidates,
      directory: browsed.directory,
      marker: parsed.marker,
      neighborhood,
      scopeIds,
    });
    return candidates;
  }

  if (parsed.target === "") {
    addParentTargetEntry({
      absolute: parsed.path.absolute,
      candidates,
      directory: start,
      neighborhood,
      marker: parsed.marker,
      scopeIds,
    });
    addDirectoryEntries({
      absolute: parsed.path.absolute,
      candidates,
      directory: start,
      marker: parsed.marker,
      neighborhood,
      scopeIds,
    });
    return candidates;
  }

  const resolved = resolveNeighborhoodPathNodes(neighborhood, parsed.path);
  const exact = resolveNeighborhoodPathNodes(neighborhood, parsed.path, true);
  if (exact.length === 1) {
    addTaskContextEntries({
      absolute: parsed.path.absolute,
      candidates,
      directory: exact[0],
      neighborhood,
      marker: parsed.marker,
      scopeIds,
    });
  } else {
    for (const node of resolved) {
      addTaskTargetEntry({
        candidates,
        node,
        targetPath: formatNodeTargetPath(
          node,
          neighborhood,
          parsed.path.absolute,
        ),
        primary: taskNodeName(node),
        marker: parsed.marker,
        scopeIds,
      });
    }
  }
  return candidates;
}

// --- execution ---

async function expandBrowseInput(
  marker: string,
  rawText: string,
  path: TaskPath,
): Promise<void> {
  try {
    const neighborhood = await loadTaskNeighborhood(state.taskId, path);
    const resolved = resolveNeighborhoodPathNodes(neighborhood, path);
    if (resolved.length === 1) {
      const fullPath = formatNodeTargetPath(
        resolved[0],
        neighborhood,
        path.absolute,
      );
      setInputValue(`${marker}${fullPath === "/" ? "/" : `${fullPath}/`}`);
      return;
    }
  } catch {
    // Keep the user's relative path if expansion cannot be resolved.
  }
  setInputValue(rawText);
}

async function executeCreateTask(
  title: string,
  remainder: string,
): Promise<void> {
  const ctx = captureSubmissionContext();
  if (!ctx.sourceTaskId) {
    addSystem("err: No active task");
    return;
  }
  if (title.trim() === "") {
    addSystem("err: Task title is required after +");
    return;
  }
  if (title.includes("/")) {
    addSystem("err: Task title cannot contain '/'");
    return;
  }
  if (title === "." || title === "..") {
    addSystem("err: Task title cannot be '.' or '..'");
    return;
  }

  const rawCwd = remainder.replace(/^\s+/u, "");
  const resolved = await resolveCoordinateSubmission(ctx, rawCwd, "plus");
  if (resolved.kind === "aborted") return;
  if (resolved.kind === "error") {
    addSystem(`err: create failed — ${resolved.error}`);
    return;
  }
  if (!isConnCurrent(ctx)) return;

  const failedAgentId = resolved.agentId ?? ctx.sourceAgentId;
  const body = {
    parentId: ctx.sourceTaskId,
    title,
    ...(resolved.cwd !== undefined ? { cwd: resolved.cwd } : {}),
    ...(resolved.agentId !== null ? { agentId: resolved.agentId } : {}),
    ...(resolved.host !== null ? { host: resolved.host } : {}),
  };

  try {
    // The server records "Created <task>" in this task's flow (the same row the
    // agent's task_create writes) and the send that follows leaves its own
    // persisted collaboration row, so the client adds nothing here: a local row
    // would duplicate that fact and disappear on reload.
    await api.createTask(body);
  } catch (err) {
    if (!isConnCurrent(ctx)) return;
    for (const line of taskAgentFailureLines(
      "create",
      err,
      failedAgentId,
      ctx.sourceCwd,
    )) {
      addSystem(line);
    }
  }
}

async function executeMessageTask(
  target: string,
  remainder: string,
): Promise<void> {
  const currentTaskId = state.taskId;
  if (!currentTaskId) {
    addSystem("err: No active task");
    return;
  }
  if (!target.trim()) {
    addSystem("err: Task target is required after @");
    return;
  }
  const path = parseTaskPath(target);
  let neighborhood: TaskNeighborhood;
  try {
    neighborhood = await loadTaskNeighborhood(currentTaskId, path);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    addSystem(`err: task list failed — ${msg}`);
    return;
  }

  const start = path.absolute
    ? neighborhood.absoluteRoot
    : neighborhood.current;
  if (!start) {
    addSystem("err: Current task not found");
    return;
  }

  const resolved = resolveMessageTargets(neighborhood, path);
  const scope = getNeighborhoodLocalScope(neighborhood);
  const scopeIds = new Set(scope.map((n) => n.id));
  const matches = resolved;
  if (matches.length !== 1) {
    addSystem(`err: Task path is incomplete or not found: '${target}'`);
    return;
  }

  const targetTask = matches[0];
  const body = remainder.trim();
  if (!body) {
    // An empty message is navigation, not a ping: selecting a target
    // without anything to say just jumps to it (the server rejects empty
    // bodies, so this is the only sensible empty-body behavior).
    await switchToTask(targetTask.id);
    return;
  }
  if (!scopeIds.has(targetTask.id)) {
    addSystem(
      `err: ${taskNodeName(targetTask)} is navigation — enter this Task before sending a message`,
    );
    return;
  }
  // No local acknowledgement: the send is recorded server-side and broadcast
  // as a collaboration row, and a local copy would just vanish on reload.
  const res = await api.sendCollaborationMessage(
    currentTaskId,
    targetTask.id,
    body,
    api.newOpId(),
  );
  if (res.kind !== "accepted") {
    const prefix =
      res.kind === "rejected" ? "message failed" : "message outcome unknown";
    addSystem(`err: ${prefix} — ${res.message}`);
  }
}

/**
 * Execute a `+` or `@` command from raw input. Returns true when the input was
 * recognised as a task command (even if execution fails), so callers can avoid
 * treating it as a normal chat message.
 */
export async function executeTaskCommand(text: string): Promise<boolean> {
  if (!isTaskCommand(text)) return false;
  let parsed;
  try {
    parsed = parseTaskCommand(text);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    addSystem(`err: ${msg}`);
    return true;
  }

  if (parsed.marker === "+") {
    await executeCreateTask(parsed.target, parsed.remainder);
  } else if (parsed.path.trailingSlash) {
    if (parsed.remainder.trim() !== "") {
      addSystem("err: A path ending in / is navigation");
    } else {
      // Re-dispatch the canonical browse path without changing its anchor.
      await expandBrowseInput(parsed.marker, text, parsed.path);
    }
  } else {
    await executeMessageTask(parsed.target, parsed.remainder);
  }
  return true;
}

// expose for tests
