import type { ConfigOption, ConfigSelectOption } from "../contracts/index.ts";

export type LogicalConfigOptionId = "model" | "mode" | "thinking";

function isSelectConfigOption(
  option: ConfigOption,
): option is ConfigSelectOption {
  return "options" in option;
}

/** Find a selectable config option by exact `id`. */
export function findSelectConfigOption(
  configOptions: readonly ConfigOption[],
  id: string,
): ConfigSelectOption | null {
  return (
    configOptions.find(
      (option): option is ConfigSelectOption =>
        isSelectConfigOption(option) && option.id === id,
    ) ?? null
  );
}

/**
 * Find the selectable thinking config option using the unified precedence:
 * `reasoning_effort` id -> `thought_level` id -> `thought_level` category.
 */
export function findThinkingConfigOption(
  configOptions: readonly ConfigOption[],
): ConfigSelectOption | null {
  return (
    findSelectConfigOption(configOptions, "reasoning_effort") ??
    findSelectConfigOption(configOptions, "thought_level") ??
    configOptions.find(
      (option): option is ConfigSelectOption =>
        isSelectConfigOption(option) && option.category === "thought_level",
    ) ??
    null
  );
}

/**
 * Resolve a logical config option (`"model" | "mode" | "thinking"`) over
 * selectable options.
 */
export function selectLogicalConfigOption(
  configOptions: readonly ConfigOption[],
  logicalId: LogicalConfigOptionId,
): ConfigSelectOption | null {
  if (logicalId === "thinking") {
    return findThinkingConfigOption(configOptions);
  }
  return findSelectConfigOption(configOptions, logicalId);
}
