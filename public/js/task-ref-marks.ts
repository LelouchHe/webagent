// Marks the reference a row makes to another task: whether that task is still
// related to the task whose transcript holds the row, and whether the name the
// row records is still its current name.
//
// A row that names another task outlives both facts. The row itself is
// history — it keeps the title it was written with, forever — so the mark is
// derived when the row renders and never written back to the event, the
// database, or anything else. Each reference has exactly one of four states:
//
//     live      @x            x is this task, its parent, or a direct child,
//                             and is still called x
//     renamed   ~~@x~~ @y     still related, and now called y
//     exited    ~~@x~~        no longer this task's parent or child (deleted,
//                             detached by archive or `child_left`, or never a
//                             relative, such as a sibling a user messaged)
//     unknown   @x            relations not read yet, a failed read, or a
//                             relative whose title is unknown
//
// Only relations decide; whether a task is active or archived does not. An
// archived tree keeps every edge inside it, and cross-host edges (an external
// parent, a remote child) count like local ones. The relation set comes from
// `task-relations.ts`, which reads the viewed task's detail from its owner.
//
// Only the reference is marked. The row keeps its normal contrast: an exited
// reference does not make the sentence around it harder to read, and opacity
// would hide a row that is still the only record of what happened from
// assistive technology.
//
// A reference is placed by task id, never by the shape of the title: titles
// repeat, contain quotes and spaces, and even contain the words between two
// references. Guessing a span from the text is therefore forbidden — a
// reference stays unmarked unless the rebuilt text lands exactly where its id
// says it does, beside the other reference the row names.
//
// Downgrade is the only acceptable failure: no relations yet, a failed read, a
// missing raw label, or an unplaceable reference leaves the reference alone.

import { formatTaskReference } from "../../src/shared/task-reference.ts";
import {
  currentTaskRelations,
  onTaskRelationsChange,
} from "./task-relations.ts";

/** One rendered reference, kept so a collection change can re-evaluate it. */
interface RegisteredRef {
  /** The row that carries the reference; detached rows are pruned by it. */
  row: HTMLElement;
  /** The reference container (`.task-ref`). */
  ref: HTMLElement;
  /** The child holding the row's own reference text, the strike target. */
  name: HTMLElement;
  /** The named (other) task. */
  taskId: string;
  /** The name the row was written with; compared with the task's current one. */
  label: string;
}

/** Rendered references, so a collection change can re-evaluate them. */
const refs = new Map<HTMLElement, RegisteredRef>();

/** The task fields a system row carries; only `kind` and `title` are required. */
export interface TaskRefRowInput {
  kind: string;
  title: string;
  /** The row's own task: `task_id` during replay, `taskId` when live. */
  ownTaskId?: string | null;
  /** `task_created` only: the created task and the raw title it was named by. */
  taskId?: string | null;
  taskTitle?: string | null;
  /** `collaboration` / `task_cancel`: both sides of the edge. */
  sourceTaskId?: string | null;
  sourceLabel?: string | null;
  targetTaskId?: string | null;
  targetLabel?: string | null;
}

/**
 * Narrow one persisted system row's `data` into the reference fields it names.
 *
 * Replay hands the stored JSON over as `unknown`: anything that is not a string
 * is "not recorded", which is `null` for every field and `""` for `kind` (the
 * kind is a dispatch key, and an unknown row simply names nothing). `ownTaskId`
 * is the task whose transcript holds the row, which only the caller knows.
 */
export function taskRefFieldsFrom(
  data: Record<string, unknown>,
  ownTaskId: string | null,
): Omit<TaskRefRowInput, "title"> {
  const text = (value: unknown): string | null =>
    typeof value === "string" ? value : null;
  return {
    kind: text(data.kind) ?? "",
    ownTaskId,
    taskId: text(data.taskId),
    taskTitle: text(data.taskTitle),
    sourceTaskId: text(data.sourceTaskId),
    sourceLabel: text(data.sourceLabel),
    targetTaskId: text(data.targetTaskId),
    targetLabel: text(data.targetLabel),
  };
}

/** A reference placed in the title, byte-for-byte as the title spells it. */
export interface TaskRefAnchor {
  text: string;
  start: number;
  end: number;
}

export interface TaskRefTarget {
  /** The task the row names. */
  taskId: string;
  /** The name the row records for it, never the task's current name. */
  label: string;
  /**
   * Where that task's reference sits in the title. Null when the rebuilt
   * reference cannot be proven to land exactly there — then nothing is
   * marked for this task.
   */
  anchor: TaskRefAnchor | null;
}

type RefPosition = "prefix" | "suffix";

interface Candidate {
  taskId: string;
  label: string;
  position: RefPosition;
}

/**
 * Resolve the references a row names, by comparing task ids.
 *
 * `task_created` names its task at the end of `Created task @x`.
 *
 * `collaboration` names both sides in `@source sent @target`, and the same
 * title is projected to the source and the target copy. Both references are
 * resolved on each copy: each is judged by its own id.
 *
 * `task_cancel` projects two different titles: the canceller reads
 * `@source cancelled @target`, the cancelled task reads `Cancelled by
 * @source`. The row's own id selects which title shape it is.
 *
 * A row of any other kind names nothing.
 */
export function resolveTaskRefs(input: TaskRefRowInput): TaskRefTarget[] {
  const anchored = collectCandidates(input).map((candidate) => ({
    taskId: candidate.taskId,
    label: candidate.label,
    anchor: placeAtEdge(input.title, candidate.label, candidate.position),
  }));
  // Mark the group or nothing. A row is only readable as the shape its kind
  // promises when every reference it names lands at its own edge — which is
  // also what proves the references are those and not an occurrence somewhere
  // in the prose — and when no two of those spans overlap. One unplaceable or
  // colliding reference makes the whole set ambiguous, so none is marked.
  const readable =
    anchored.every((target) => target.anchor !== null) &&
    !hasOverlappingAnchors(anchored);
  return anchored.map((target) => ({
    ...target,
    anchor: readable ? target.anchor : null,
  }));
}

/** Whether any two placed references share part of the title. */
function hasOverlappingAnchors(targets: TaskRefTarget[]): boolean {
  const placed = targets
    .map((target) => target.anchor)
    .filter((anchor): anchor is TaskRefAnchor => anchor !== null);
  return placed.some((anchor, index) =>
    placed.some(
      (other, otherIndex) =>
        otherIndex > index &&
        anchor.start < other.end &&
        other.start < anchor.end,
    ),
  );
}

/** The references a row of this kind and side can name, in title order. */
function collectCandidates(input: TaskRefRowInput): Candidate[] {
  const own = input.ownTaskId ?? null;
  const sourceTaskId = input.sourceTaskId ?? null;
  const targetTaskId = input.targetTaskId ?? null;
  const candidates: Candidate[] = [];
  const push = (
    taskId: string | null,
    label: string | null | undefined,
    position: RefPosition,
  ) => {
    if (taskId !== null && label != null) {
      candidates.push({ taskId, label, position });
    }
  };

  if (input.kind === "task_created") {
    push(input.taskId ?? null, input.taskTitle, "suffix");
  } else if (input.kind === "collaboration") {
    push(sourceTaskId, input.sourceLabel, "prefix");
    push(targetTaskId, input.targetLabel, "suffix");
  } else if (input.kind === "task_cancel") {
    if (own !== null && own === sourceTaskId) {
      push(sourceTaskId, input.sourceLabel, "prefix");
      push(targetTaskId, input.targetLabel, "suffix");
    } else if (own !== null && own === targetTaskId) {
      push(sourceTaskId, input.sourceLabel, "suffix");
    }
  }
  return candidates;
}

/**
 * Place one reference at the edge its id implies, or nowhere. Only an exact
 * match of the rebuilt reference at that edge counts; searching for it anywhere
 * in the title would let prose that merely contains the name pass as the
 * reference.
 */
function placeAtEdge(
  title: string,
  label: string,
  position: RefPosition,
): TaskRefAnchor | null {
  const text = formatTaskReference(label);
  if (position === "prefix") {
    if (!title.startsWith(text)) return null;
    return { text, start: 0, end: text.length };
  }
  if (!title.endsWith(text)) return null;
  const start = title.length - text.length;
  return { text, start, end: title.length };
}

interface RefState {
  state: "live" | "renamed" | "exited" | "unknown";
  currentTitle: string | null;
}

function deriveState(ref: RegisteredRef): RefState {
  const relations = currentTaskRelations();
  if (relations === null) return { state: "unknown", currentTitle: null };
  if (!relations.titles.has(ref.taskId)) {
    return { state: "exited", currentTitle: null };
  }
  const currentTitle = relations.titles.get(ref.taskId) ?? null;
  // A relative without a known title cannot prove the recorded name is
  // current, so it is left alone instead of being called renamed.
  if (currentTitle === null) return { state: "unknown", currentTitle: null };
  return {
    state: currentTitle === ref.label ? "live" : "renamed",
    currentTitle,
  };
}

function hiddenText(text: string): HTMLElement {
  const el = document.createElement("span");
  el.className = "visually-hidden";
  el.textContent = text;
  return el;
}

function applyRef(ref: RegisteredRef): void {
  // Rewrite from the row's own reference every time: additions and removals
  // are then both idempotent, and a reference can move live → renamed →
  // exited → live without leaving a stale strike, name, or screen-reader note.
  while (ref.name.nextSibling) ref.name.nextSibling.remove();
  ref.ref.removeAttribute("data-ref-state");

  const { state, currentTitle } = deriveState(ref);
  if (state === "exited") {
    ref.ref.setAttribute("data-ref-state", "exited");
    ref.ref.append(hiddenText(" (exited)"));
  } else if (state === "renamed" && currentTitle !== null) {
    ref.ref.setAttribute("data-ref-state", "renamed");
    // The appended current name is only text: it says what to use now. It is
    // not a link and it is not written back to the row.
    const current = document.createElement("span");
    current.className = "task-ref-current";
    current.textContent = ` ${formatTaskReference(currentTitle)}`;
    ref.ref.append(current, hiddenText(" (renamed)"));
  }
}

/** Re-evaluate every reference already rendered; used when the collection moves. */
export function refreshTaskRefMarks(): void {
  for (const [el, ref] of refs) {
    // A row with no parent anywhere was detached and will not come back. A
    // replay row still inside its fragment has a parent, and is about to be
    // inserted, so it stays registered.
    if (ref.row.parentNode === null) refs.delete(el);
    else applyRef(ref);
  }
}

/**
 * Register a just-rendered reference that names `taskId` with the name the row
 * recorded, and mark it from the collection as it stands. Rendering is the
 * single moment a reference is evaluated for the first time, so history
 * replay, live insertion, and a back-paged fragment all agree without a later
 * pass over the DOM. The span must be freshly created by the renderer: the
 * recorded name is taken from its text, so registering an already-marked span
 * would fold the appended current name into the struck one.
 */
export function registerTaskRefRow(
  row: HTMLElement,
  ref: HTMLElement,
  taskId: string,
  label: string,
): void {
  // The row's reference text becomes its own child so the strike can be
  // scoped to it alone and the appended current name cannot inherit it.
  const name = document.createElement("span");
  name.className = "task-ref-name";
  name.textContent = ref.textContent;
  ref.replaceChildren(name);
  const registered: RegisteredRef = { row, ref, name, taskId, label };
  refs.set(ref, registered);
  applyRef(registered);
}

onTaskRelationsChange(refreshTaskRefMarks);
