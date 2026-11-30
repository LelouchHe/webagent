import type { LocalTaskRelationFact } from "../host/api.ts";

export function isDirectRelative(
  source: LocalTaskRelationFact,
  target: LocalTaskRelationFact,
): boolean {
  if (source.id === target.id) return false;
  return source.parentId === target.id || target.parentId === source.id;
}

export function assertLocalHistoryTarget(
  source: LocalTaskRelationFact | undefined,
  target: LocalTaskRelationFact | undefined,
): void {
  if (
    !source ||
    !target ||
    (source.id !== target.id && !isDirectRelative(source, target))
  ) {
    throw new Error("target_not_allowed");
  }
}
