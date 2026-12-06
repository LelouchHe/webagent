interface TaskRelation {
  id: string;
  parentId: string | null;
}

export function isDirectRelative(
  source: TaskRelation,
  target: TaskRelation,
): boolean {
  return (
    source.id !== target.id &&
    (source.parentId === target.id || target.parentId === source.id)
  );
}
