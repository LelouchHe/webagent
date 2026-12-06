// SlashItemSpec — visual template for a single slash menu item.
// One renderer (`renderItem`) consumes this; sources (walker / tests) produce it.
//
// The spec covers visual content, completion value, and selection behavior.
// The walker chooses `prefix` and source classes (see slash-tree.ts).
//
// `path` adds a second grid row. `multilinePrimary` preserves label line breaks.
export interface SlashItemSpec {
  /** Main label, natural width, never truncated. */
  primary: string;
  multilinePrimary?: boolean;
  /** Producer-given identity, used by live repaints to keep the row selected.
   *  Rows from a live source set it; static rows leave it unset. */
  key?: string;
  /** L1 right-side dim/secondary text (single & double row both use). */
  secondary?: string;
  /** Alternate L1 secondary text shown only while this row is selected. */
  selectedSecondary?: string;
  /** Path string, L2 left, left-truncated. Presence flips to double-row. */
  path?: string;
  /** L2 right-side dim text (only meaningful when path present). */
  pathSecondary?: string;
  /** Current value marker — walker auto-renders `*` prefix + green color. */
  current?: boolean;
  /** Value inserted by Tab. Defaults to `primary`; useful when a short label
   *  represents a full path/id. Not rendered. */
  fill?: string;
  /** Keep the menu open after Tab fills this data row, allowing hierarchical
   *  pickers to load the next scope. Defaults to false. */
  continueOnFill?: boolean;
  /** Selection action (Click, or Tab+Enter). Missing = click completes via
   *  the same fill Tab uses instead of executing. */
  onSelect?: () => void | Promise<void>;
  /** Recheck a live candidate before Tab/click; stale rows are discarded. */
  isSelectable?: () => boolean;
  onUnavailable?: () => void;
}

/** Prefix glyph chosen by the walker, not the spec author. */
export type SlashPrefix = "" | "›" | "↵" | "*";

// Step 2 implements this. Stub so other modules can import the type now.
export function renderItem(
  spec: SlashItemSpec,
  isSelected: boolean,
  prefix: SlashPrefix,
): HTMLElement {
  const item = document.createElement("div");
  item.className = "slash-item" + (isSelected ? " selected" : "");
  item.classList.toggle(
    "slash-multiline-primary",
    spec.multilinePrimary === true,
  );

  const isDouble = spec.path !== undefined;

  // L1 row: prefix | primary | secondary
  const l1 = document.createElement("div");
  l1.className = "slash-row-l1";

  const prefixEl = document.createElement("span");
  prefixEl.className = "slash-prefix";
  prefixEl.textContent = prefix;
  l1.appendChild(prefixEl);

  const primaryEl = document.createElement("span");
  primaryEl.className =
    "slash-primary" + (spec.current ? " slash-current" : "");
  primaryEl.textContent = spec.primary;
  l1.appendChild(primaryEl);

  const secondary =
    isSelected && spec.selectedSecondary !== undefined
      ? spec.selectedSecondary
      : spec.secondary;
  if (secondary !== undefined) {
    const secondaryEl = document.createElement("span");
    secondaryEl.className = "slash-secondary";
    secondaryEl.textContent = secondary;
    l1.appendChild(secondaryEl);
  }

  item.appendChild(l1);

  if (isDouble) {
    const l2 = document.createElement("div");
    l2.className = "slash-row-l2";

    const pathEl = document.createElement("span");
    pathEl.className = "slash-path";
    pathEl.textContent = spec.path!;
    l2.appendChild(pathEl);

    if (spec.pathSecondary !== undefined) {
      const pathSecEl = document.createElement("span");
      pathSecEl.className = "slash-path-secondary";
      pathSecEl.textContent = spec.pathSecondary;
      l2.appendChild(pathSecEl);
    }

    item.appendChild(l2);
  }

  return item;
}
