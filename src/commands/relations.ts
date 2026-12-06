import type { LocalTaskRelationFact } from "../host/api.ts";
import { isDirectRelative } from "../shared/task-relations.ts";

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
