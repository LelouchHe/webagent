import type { MessageIngressInput } from "../types.ts";

export interface InboxMessageView {
  id: string;
  fromRef: string;
  fromLabel: string | null;
  toRef: string;
  deliver: string;
  dedupKey: string | null;
  title: string;
  body: string;
  cwd: string | null;
  createdAt: string;
}

export type InboxCreateResult =
  | { kind: "ok"; id: string; delivered: "task" | "pending" }
  | { kind: "task_not_found" };

export type InboxConsumeResult =
  | { kind: "ok"; taskId: string; alreadyConsumed: boolean }
  | { kind: "not_found" }
  | { kind: "manager_unavailable" }
  | { kind: "agent_unavailable"; message: string }
  | { kind: "invalid_directory"; message: string }
  | { kind: "failed"; message: string };

export type InboxAckResult = { kind: "ok" } | { kind: "not_found" };

export interface InboxService {
  create(input: MessageIngressInput): InboxCreateResult;
  list(): InboxMessageView[];
  getById(id: string): InboxMessageView | undefined;
  consume(id: string, inheritFromTaskId?: string): Promise<InboxConsumeResult>;
  delete(id: string): InboxAckResult;
  pendingCount(): number;
}
