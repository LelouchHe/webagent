// `/view` slash command integration: directory-scoped fetching, local final-
// segment filtering, folder drill-down, and file handoff to file-viewer.ts.

import * as api from "./api.ts";
import { state, dom, setInputValue } from "./state.ts";
import { addSystem } from "./render.ts";
import type { SlashItemSpec } from "./slash-render.ts";
import {
  fileFilter,
  foldCwdPath,
  joinListedPath,
  resolveBrowseTarget,
  resolveViewPath,
  wantsHidden,
} from "./file-browser.ts";
import { openFileInfo } from "./file-viewer.ts";

export interface FileBrowserItem {
  name: string;
  /** Canonical path for identity/debugging; not written into the input UI. */
  path: string;
  /** Home-abbreviated path used by Tab, clicks, and the viewer header. */
  pathDisplay: string;
  kind: "file" | "dir";
  size: number | null;
  mtime: number;
  parent?: boolean;
  address?: api.MachineAddress;
}

function currentFileAddress(): api.MachineAddress {
  return { at: state.taskId ?? undefined };
}

function isCurrentAddress(address?: api.MachineAddress): boolean {
  return (address?.at ?? null) === (state.taskId ?? null);
}

function directoryInput(path: string): string {
  return path === "/" ? "/view /" : `/view ${path.replace(/\/+$/, "")}/`;
}

export function enterViewDirectory(path: string): void {
  setInputValue(directoryInput(path));
  dom.input.focus();
}

/** Cache partition for the query-aware slash fetch contract. Hidden entries
 *  are a second listing of the same directory, so the flag partitions the
 *  fetch cache instead of waiting for the directory itself to change. */
export function viewFetchKey(query: string): string {
  const target = resolveBrowseTarget(query, state.taskCwd);
  const directory =
    target.directory === "/"
      ? target.directory
      : target.directory.replace(/\/+$/, "");
  const address = state.taskId ?? "";
  return `${address}\u0000${
    wantsHidden(target.filter) ? `${directory}\u0000hidden` : directory
  }`;
}

export async function fetchViewItems(
  query: string,
): Promise<FileBrowserItem[]> {
  const target = resolveBrowseTarget(query, state.taskCwd);
  const address = currentFileAddress();
  const result = await api.listFiles(target.directory, {
    includeHidden: wantsHidden(target.filter),
    ...address,
  });
  const items: FileBrowserItem[] = [];
  if (result.parent !== result.path) {
    items.push({
      name: "..",
      path: result.parent,
      pathDisplay: result.parentDisplay ?? result.parent,
      kind: "dir",
      size: null,
      mtime: 0,
      parent: true,
      address,
    });
  }
  for (const entry of result.entries) {
    items.push({
      ...entry,
      address,
      path: joinListedPath(result.path, entry.name),
      pathDisplay: joinListedPath(
        result.pathDisplay ?? result.path,
        entry.name,
      ),
    });
  }
  return items;
}

export function viewItemMatches(item: unknown, query: string): boolean {
  const row = item as FileBrowserItem;
  const filter = fileFilter(query);
  if (!filter) return true;
  // The parent row is the one entry a dot filter must not swallow: `.` and `..`
  // are prefixes of its name, and it is navigation, not a hidden entry.
  if (row.parent) return "..".startsWith(filter);
  // Otherwise a dot filter addresses hidden entries only, with prefix
  // semantics: they are the entries a plain listing never showed, and
  // `includes` would let `README.md` answer a `.` filter.
  if (wantsHidden(filter)) return row.name.toLowerCase().startsWith(filter);
  return row.name.toLowerCase().includes(filter);
}

function formatSize(size: number | null): string | undefined {
  if (size === null) return undefined;
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KiB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MiB`;
}

export function viewItemSpec(item: unknown): SlashItemSpec {
  const row = item as FileBrowserItem;
  if (row.kind === "dir") {
    const display = row.parent ? ".." : `${row.name}/`;
    return {
      primary: display,
      secondary: row.parent ? "parent" : "folder",
      fill: directoryInput(row.pathDisplay).slice("/view ".length),
      continueOnFill: true,
      isSelectable: () => isCurrentAddress(row.address),
      onUnavailable: () =>
        addSystem("view: task changed; reopen the directory"),
      onSelect: () => {
        if (!isCurrentAddress(row.address)) {
          addSystem("view: task changed; reopen the directory");
          return;
        }
        enterViewDirectory(row.pathDisplay);
      },
    };
  }
  return {
    primary: row.name,
    secondary: formatSize(row.size),
    fill: row.pathDisplay,
    isSelectable: () => isCurrentAddress(row.address),
    onUnavailable: () => addSystem("view: task changed; reopen the file"),
    onSelect: () => openViewPath(row.pathDisplay, row.address),
  };
}

/** Enter dispatch: directory → drill down; file → responsive viewer. */
export async function openViewPath(
  query: string,
  capturedAddress = currentFileAddress(),
): Promise<void> {
  try {
    if (!isCurrentAddress(capturedAddress)) {
      throw new Error("Task changed; reopen the file picker");
    }
    // Same fold the create path uses, so a file opened from the picker is the
    // one the picker listed.
    const path = foldCwdPath(resolveViewPath(query, state.taskCwd));
    const info = await api.getFileInfo(path, capturedAddress);
    if (!isCurrentAddress(capturedAddress)) {
      throw new Error("Task changed; reopen the file picker");
    }
    if (info.kind === "dir") {
      enterViewDirectory(info.pathDisplay ?? info.path);
      return;
    }
    await openFileInfo(info, capturedAddress);
  } catch (err) {
    addSystem(
      `view: ${err instanceof Error ? err.message : "Unable to open path"}`,
    );
  }
}
