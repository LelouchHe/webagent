import { z } from "zod";
import { StoredEventSchema } from "../../contracts/index.ts";
import type { CanonicalTaskHistoryEvent } from "../../task-history.ts";

const TaskEventSchema = z.object(StoredEventSchema.shape).extend({
  id: z.number().int().optional(),
  taskId: z.string().min(1),
  seq: z.number().int().positive(),
  createdAt: z.string(),
});

const TaskFeedEntrySchema = z.object({
  feed: z.string().min(1),
  pos: z.number().int().positive(),
  prev: z.number().int().nonnegative(),
  data: TaskEventSchema,
});

export interface OwnerTaskHistoryEvent extends CanonicalTaskHistoryEvent {
  parsedData: Record<string, unknown>;
}

export function decodeOwnerTaskEventsWith(
  raw: unknown,
  taskId: string,
  onInvalid: () => never,
): OwnerTaskHistoryEvent[] {
  const parsed = z.object({ events: z.array(z.unknown()) }).safeParse(raw);
  if (!parsed.success) onInvalid();
  return parsed.data.events.map((event) => {
    const entry = TaskFeedEntrySchema.safeParse(event);
    if (
      !entry.success ||
      entry.data.feed !== taskId ||
      entry.data.data.taskId !== taskId ||
      entry.data.pos !== entry.data.data.seq
    ) {
      onInvalid();
    }
    const row = entry.data.data;
    let parsedData: unknown;
    try {
      parsedData = JSON.parse(row.data) as unknown;
    } catch {
      onInvalid();
    }
    if (
      !parsedData ||
      typeof parsedData !== "object" ||
      Array.isArray(parsedData)
    ) {
      onInvalid();
    }
    return {
      task_id: row.taskId,
      seq: row.seq,
      type: row.type,
      created_at: row.createdAt,
      from_ref: row.fromRef,
      data: row.data,
      parsedData: parsedData as Record<string, unknown>,
    };
  });
}
