import { z } from "zod";
import type { RemoteTaskDeleteAttempt } from "../api.ts";
import { HTTP_STATUS } from "../../http-status.ts";

const RemoteDeleteRejectionSchema = z.object({
  error: z.string().min(1),
  code: z.string().min(1),
  failedTaskId: z.string().min(1).optional(),
});

const PlainErrorSchema = z.object({
  error: z.string().min(1),
});

export function decodeRemoteDeleteRejection(
  status: number,
  body: unknown,
):
  | Extract<RemoteTaskDeleteAttempt, { kind: "deleted" | "rejected" }>
  | undefined {
  const typed = RemoteDeleteRejectionSchema.safeParse(body);
  if (typed.success) {
    if (
      status === HTTP_STATUS.NOT_FOUND &&
      typed.data.code === "task_not_routed"
    ) {
      return { kind: "deleted" };
    }
    return { kind: "rejected", status, reason: typed.data.error };
  }
  if (
    status === HTTP_STATUS.NOT_FOUND &&
    PlainErrorSchema.safeParse(body).success &&
    Object.keys(body as object).length === 1 &&
    (body as { error: string }).error === "Task not found"
  ) {
    return { kind: "deleted" };
  }
  if (status === HTTP_STATUS.UNAUTHORIZED || status === HTTP_STATUS.FORBIDDEN) {
    const plain = PlainErrorSchema.safeParse(body);
    if (plain.success) {
      return { kind: "rejected", status, reason: plain.data.error };
    }
  }
  return undefined;
}
