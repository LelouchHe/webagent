import { randomUUID } from "node:crypto";
import type {
  InboxAckResult,
  InboxConsumeResult,
  InboxCreateResult,
  InboxMessageView,
  InboxService,
} from "./api/index.ts";
import { log } from "./log.ts";
import type { PushService } from "./push-service.ts";
import { isoFromMillis } from "./shared/time.ts";
import type { Store } from "./store/index.ts";
import { InvalidTaskDirectoryError, type TaskManager } from "./task/index.ts";
import {
  errorMessage,
  type AgentEvent,
  type MessageIngressInput,
} from "./types.ts";

const mlog = log.scope("routes").scope("msg");

export interface InboxServiceDeps {
  store: Store;
  tasks?: TaskManager;
  pushService?: Pick<PushService, "sendForMessage" | "sendClose">;
  broadcast: (event: AgentEvent) => void;
}

export function createInboxService(deps: InboxServiceDeps): InboxService {
  const { store, tasks, pushService, broadcast } = deps;

  function broadcastInboxCount(): void {
    broadcast({
      type: "inbox_count_changed",
      pendingCount: store.countUnprocessed(),
    });
  }

  function ackOrDelete(id: string): InboxAckResult {
    const changes = store.deleteMessage(id);
    if (changes === 0) return { kind: "not_found" };
    broadcast({ type: "message_acked", messageId: id });
    broadcastInboxCount();
    if (pushService) void pushService.sendClose(id);
    mlog.info("ack", { msg_id: id });
    return { kind: "ok" };
  }

  function toInboxMessageView(
    message: NonNullable<ReturnType<Store["getMessage"]>>,
  ): InboxMessageView {
    return {
      id: message.id,
      fromRef: message.from_ref,
      fromLabel: message.from_label,
      toRef: message.to_ref,
      deliver: message.deliver,
      dedupKey: message.dedup_key,
      title: message.title,
      body: message.body,
      cwd: message.cwd,
      createdAt: isoFromMillis(message.created_at),
    };
  }

  return {
    create(input: MessageIngressInput): InboxCreateResult {
      const id = `msg-${randomUUID().replace(/-/g, "").slice(0, 16)}`;

      if (input.to.startsWith("task:")) {
        const targetSid = input.to.slice("task:".length);
        const task = store.getTask(targetSid);
        if (!task) return { kind: "task_not_found" };
        tasks?.flushBuffers(targetSid);
        const data = {
          message_id: id,
          from_ref: input.from_ref,
          from_label: input.from_label ?? null,
          title: input.title,
          body: input.body,
          cwd: input.cwd ?? null,
        };
        store.saveEvent(targetSid, "message", data, {
          from_ref: input.from_ref,
        });
        broadcast({
          type: "message",
          taskId: targetSid,
          ...data,
        });
        if (pushService) {
          void pushService.sendForMessage({
            id,
            to: input.to,
            body: input.body,
            from_label: input.from_label,
            from_ref: input.from_ref,
            deliver: input.deliver,
            dedup_key: input.dedup_key ?? null,
          });
        }
        mlog.info("ingress bound", {
          msg_id: id,
          sess_id: targetSid.slice(0, 8),
        });
        return { kind: "ok", id, delivered: "task" };
      }

      const dedupKey = input.dedup_key ?? null;
      if (dedupKey) {
        const prior = store.findBySupersede(input.to, dedupKey);
        if (prior) {
          store.deleteMessage(prior.id);
          mlog.info("dedup_key supersede", {
            to: input.to,
            dedup_key: dedupKey,
            old_msg_id: prior.id,
            new_msg_id: id,
          });
        }
      }
      store.createMessage({
        id,
        from_ref: input.from_ref,
        from_label: input.from_label ?? null,
        to_ref: input.to,
        deliver: input.deliver,
        dedup_key: dedupKey,
        title: input.title,
        body: input.body,
        cwd: input.cwd ?? null,
        created_at: Date.now(),
      });
      broadcast({ type: "message_created", messageId: id });
      broadcastInboxCount();
      if (pushService) {
        void pushService.sendForMessage({
          id,
          to: input.to,
          body: input.body,
          from_label: input.from_label,
          from_ref: input.from_ref,
          deliver: input.deliver,
          dedup_key: dedupKey,
        });
      }
      mlog.info("ingress unbound", {
        msg_id: id,
        from_ref: input.from_ref,
      });
      return { kind: "ok", id, delivered: "pending" };
    },

    list(): InboxMessageView[] {
      return store.listUnprocessed().map(toInboxMessageView);
    },

    getById(id: string): InboxMessageView | undefined {
      const row = store.getMessage(id);
      if (!row) return undefined;
      return toInboxMessageView(row);
    },

    async consume(
      id: string,
      inheritFromTaskId?: string,
    ): Promise<InboxConsumeResult> {
      if (!tasks) return { kind: "manager_unavailable" };

      let bridge;
      try {
        bridge = await tasks.resolveDefaultTransport();
      } catch (err) {
        return {
          kind: "agent_unavailable",
          message: `Agent not available: ${errorMessage(err)}`,
        };
      }

      let out: { taskId: string; alreadyConsumed: boolean } | null;
      try {
        out = await tasks.consumeMessage(bridge, id, inheritFromTaskId);
      } catch (err) {
        if (err instanceof InvalidTaskDirectoryError) {
          return { kind: "invalid_directory", message: err.message };
        }
        return { kind: "failed", message: errorMessage(err) };
      }

      if (!out) return { kind: "not_found" };

      broadcast({
        type: "message_consumed",
        messageId: id,
        taskId: out.taskId,
      });
      broadcastInboxCount();
      if (!out.alreadyConsumed && pushService) {
        void pushService.sendClose(id);
      }
      mlog.info("consume", {
        msg_id: id,
        sess_id: out.taskId.slice(0, 8),
        already_consumed: out.alreadyConsumed,
      });
      return {
        kind: "ok",
        taskId: out.taskId,
        alreadyConsumed: out.alreadyConsumed,
      };
    },

    delete(id: string): InboxAckResult {
      return ackOrDelete(id);
    },

    pendingCount(): number {
      return store.countUnprocessed();
    },
  };
}
