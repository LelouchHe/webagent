import type { ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import type { AgentEvent } from "./types.ts";
import { enrichEventForDisplay, type LabelMap } from "./attachment-labels.ts";
import { log } from "./log.ts";
import {
  reSignEventPayloadAttachments,
  type EventFeedEntry,
} from "./event-egress.ts";
import { SSE_HEARTBEAT_INTERVAL_MS } from "./shared/stream-supervisor.ts";

const slog = log.scope("sse");

/**
 * SSE heartbeat frame — a NAMED event so clients distinguish liveness pulses
 * from default data frames and browsers can refresh visibility TTLs.
 */
const SSE_HEARTBEAT_FRAME = "event: heartbeat\ndata: {}\n\n";

export type SseSource = "tasks" | "linked-tasks" | "link";

export interface LinkedTaskRoot {
  readonly root: string;
  readonly remoteHost: string;
}

export interface SseRelationFacts {
  resolveLinkedTaskRoot(taskId: string): LinkedTaskRoot | null;
}

export interface SseClient {
  id: string;
  res: ServerResponse;
  source: SseSource;
  tokenName?: string;
  tokenHash?: string;
  onClose?: () => void;
}

function withRootField(jsonObject: string, root: string): string {
  return `${jsonObject.slice(0, -1)},"root":${JSON.stringify(root)}}`;
}

/**
 * Manages Server-Sent Event connections for all `/api/v1/events/stream`
 * sources (`tasks`, `linked-tasks`, `link`).
 */
export class SseManager {
  readonly clients = new Map<string, SseClient>();
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private readonly heartbeatInterval: number;
  private onRemoveCallback: ((clientId: string) => void) | null = null;
  private isTokenHashRevoked: ((tokenHash: string) => boolean) | null = null;
  private relationFacts: SseRelationFacts | null = null;
  private attachmentSecret: Buffer | null = null;
  private getLabelMap: ((taskId: string) => LabelMap) | null = null;
  private readonly stagedToolRawOutputs = new Map<string, unknown>();

  constructor(heartbeatMs = SSE_HEARTBEAT_INTERVAL_MS) {
    this.heartbeatInterval = heartbeatMs;
  }

  /**
   * Stage stripped `rawOutput` for an immediately-following committed
   * `tool_call_update` so the feed client receives the separate ephemeral.
   */
  stageToolCallRawOutput(
    taskId: string,
    toolCallId: string,
    rawOutput: unknown,
  ): void {
    this.stagedToolRawOutputs.set(`${taskId}:${toolCallId}`, rawOutput);
  }

  /** Register a callback invoked when a client disconnects. */
  onRemove(cb: (clientId: string) => void): void {
    this.onRemoveCallback = cb;
  }

  /** When set, every outgoing local SSE message has its image URLs re-signed
   *  with a fresh exp/sig — required for stored events to render past the
   *  original 1h signature TTL. */
  setAttachmentSecret(secret: Buffer): void {
    this.attachmentSecret = secret;
  }

  /**
   * Wire a label-map provider to enrich attachment uuid paths with
   * user-friendly labels at egress (CLAUDE.md "Attachment label
   * egress rewrite"). DB still stores raw events.
   */
  setLabelMapProvider(fn: (taskId: string) => LabelMap): void {
    this.getLabelMap = fn;
  }

  /** Install store-backed external-parent resolution for `linked-tasks` streams. */
  setRelationFacts(facts: SseRelationFacts): void {
    this.relationFacts = facts;
  }

  /** Install a revocation check called on every heartbeat with the client's
   *  token hash. If it returns true the SSE connection is closed immediately. */
  setRevocationCheck(check: (tokenHash: string) => boolean): void {
    this.isTokenHashRevoked = check;
  }

  /** Start the periodic heartbeat. Call once after construction. */
  startHeartbeat(): void {
    if (this.heartbeatTimer) return;
    this.heartbeatTimer = setInterval(() => {
      for (const client of [...this.clients.values()]) {
        if (client.res.writableEnded) {
          this.remove(client.id, "closed");
          continue;
        }
        if (client.tokenHash && this.isTokenHashRevoked?.(client.tokenHash)) {
          try {
            client.res.end();
          } catch {
            /* already torn down */
          }
          this.remove(client.id, "token-revoked");
          continue;
        }
        try {
          client.res.write(SSE_HEARTBEAT_FRAME);
        } catch (err) {
          slog.warn("write failed", { clientId: client.id, err: String(err) });
          this.remove(client.id, "write-failed");
        }
      }
    }, this.heartbeatInterval);
    this.heartbeatTimer.unref();
  }

  /** Stop the heartbeat (e.g. on shutdown). */
  stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  /** Generate a unique client ID. */
  generateClientId(): string {
    return `cl-${randomBytes(6).toString("hex")}`;
  }

  /** Register a new SSE client connection. */
  add(client: SseClient): void {
    this.clients.set(client.id, client);
    slog.info("connected", {
      clientId: client.id,
      source: client.source,
      clients: this.clients.size,
    });
    client.res.on("close", () => {
      this.remove(client.id, "closed");
    });
  }

  /** Write a single heartbeat frame to the given client. */
  writeHeartbeat(client: SseClient): void {
    if (client.res.writableEnded) return;
    try {
      client.res.write(SSE_HEARTBEAT_FRAME);
    } catch {
      // socket already dead; res.on("close") will clean up
    }
  }

  /** Remove a client by ID. Invokes `client.onClose` at most once. */
  remove(id: string, reason = "closed"): void {
    const client = this.clients.get(id);
    if (client && this.clients.delete(id)) {
      slog.info("disconnected", {
        clientId: id,
        source: client.source,
        reason,
        clients: this.clients.size,
      });
      try {
        client.onClose?.();
      } catch {
        /* cleanup must not block removal notification */
      }
    }
    this.onRemoveCallback?.(id);
  }

  private serializeLocalEvent(event: AgentEvent): string {
    let outEvent = event;
    if (this.getLabelMap) {
      const sid = (event as Record<string, unknown>).taskId as
        string | undefined;
      if (sid) {
        const map = this.getLabelMap(sid);
        if (map.size > 0) outEvent = enrichEventForDisplay(event, map);
      }
    }
    let data = JSON.stringify(outEvent);
    if (this.attachmentSecret && data.includes("/attachments/")) {
      data = reSignEventPayloadAttachments(
        outEvent.type,
        data,
        this.attachmentSecret,
      );
    }
    return data;
  }

  private writeFrame(client: SseClient, frame: string): void {
    if (client.res.writableEnded) return;
    try {
      client.res.write(frame);
    } catch (err) {
      slog.warn("write failed", { clientId: client.id, err: String(err) });
      this.remove(client.id, "write-failed");
    }
  }

  /** Send an SSE event to a single client. */
  sendEvent(client: SseClient, event: AgentEvent): void {
    if (client.res.writableEnded) return;
    const data = this.serializeLocalEvent(event);
    this.writeFrame(client, `data: ${data}\n\n`);
  }

  private takeStagedToolRawOutput(
    entry: EventFeedEntry,
  ): { id: string; rawOutput: unknown } | null {
    if (entry.data.type !== "tool_call_update") return null;
    try {
      const parsed = JSON.parse(entry.data.data) as { id?: unknown };
      if (typeof parsed.id !== "string") return null;
      const key = `${entry.feed}:${parsed.id}`;
      if (!this.stagedToolRawOutputs.has(key)) return null;
      const rawOutput = this.stagedToolRawOutputs.get(key);
      this.stagedToolRawOutputs.delete(key);
      return { id: parsed.id, rawOutput };
    } catch {
      return null;
    }
  }

  /**
   * Broadcast a committed persisted event feed entry to matching SSE clients.
   */
  broadcastFeedEntry(entry: EventFeedEntry): void {
    const stagedRawOutput = this.takeStagedToolRawOutput(entry);
    const snapshot = [...this.clients.values()];
    if (snapshot.length === 0) return;

    let linkedRootResolved = false;
    let linkedRoot: LinkedTaskRoot | null = null;
    const resolveRoot = (): LinkedTaskRoot | null => {
      if (!linkedRootResolved) {
        linkedRootResolved = true;
        linkedRoot =
          this.relationFacts?.resolveLinkedTaskRoot(entry.feed) ?? null;
      }
      return linkedRoot;
    };

    const feedJson = JSON.stringify(entry);
    const rawOutputJson =
      stagedRawOutput !== null
        ? JSON.stringify({
            type: "tool_call_raw_output",
            taskId: entry.feed,
            id: stagedRawOutput.id,
            rawOutput: stagedRawOutput.rawOutput,
          })
        : null;
    let tasksFeedFrame: string | null = null;
    let tasksRawOutputFrame: string | null = null;
    let linkedFeedFrame: string | null = null;
    let linkedRawOutputFrame: string | null = null;

    for (const client of snapshot) {
      if (client.res.writableEnded || client.source === "link") continue;
      if (client.source === "tasks") {
        tasksFeedFrame ??= `data: ${feedJson}\n\n`;
        this.writeFrame(client, tasksFeedFrame);
        if (rawOutputJson !== null) {
          tasksRawOutputFrame ??= `data: ${rawOutputJson}\n\n`;
          this.writeFrame(client, tasksRawOutputFrame);
        }
        continue;
      }
      const root = resolveRoot();
      if (!root || client.tokenName !== root.remoteHost) continue;
      linkedFeedFrame ??= `data: ${withRootField(feedJson, root.root)}\n\n`;
      this.writeFrame(client, linkedFeedFrame);
      if (rawOutputJson !== null) {
        linkedRawOutputFrame ??= `data: ${withRootField(rawOutputJson, root.root)}\n\n`;
        this.writeFrame(client, linkedRawOutputFrame);
      }
    }
  }

  /**
   * Broadcast a local event to matching SSE clients.
   */
  broadcast(event: AgentEvent): void {
    const snapshot = [...this.clients.values()];
    if (snapshot.length === 0) return;

    const rawTaskId =
      event.type === "message_consumed"
        ? null
        : (event as Record<string, unknown>).taskId;
    const taskId = typeof rawTaskId === "string" ? rawTaskId : null;

    let linkedRootResolved = false;
    let linkedRoot: LinkedTaskRoot | null = null;
    const resolveRoot = (): LinkedTaskRoot | null => {
      if (!linkedRootResolved) {
        linkedRootResolved = true;
        linkedRoot =
          taskId !== null
            ? (this.relationFacts?.resolveLinkedTaskRoot(taskId) ?? null)
            : null;
      }
      return linkedRoot;
    };

    let dataJson: string | null = null;
    let tasksFrame: string | null = null;
    let linkedFrame: string | null = null;

    for (const client of snapshot) {
      if (client.res.writableEnded || client.source === "link") continue;
      if (client.source === "tasks") {
        dataJson ??= this.serializeLocalEvent(event);
        tasksFrame ??= `data: ${dataJson}\n\n`;
        this.writeFrame(client, tasksFrame);
        continue;
      }
      const root = resolveRoot();
      if (!root || client.tokenName !== root.remoteHost) continue;
      dataJson ??= this.serializeLocalEvent(event);
      linkedFrame ??= `data: ${withRootField(dataJson, root.root)}\n\n`;
      this.writeFrame(client, linkedFrame);
    }
  }

  /**
   * Forward a remote task frame (with upstream `root` already stripped) through
   * the same local filtering path, anchored at `localParentTaskId`. Never
   * re-signs attachments, rewrites labels, or mutates `permission_request.rawInput`.
   */
  forwardRemoteFrame(
    frame: Record<string, unknown>,
    localParentTaskId: string,
  ): void {
    const snapshot = [...this.clients.values()];
    if (snapshot.length === 0) return;

    const allowLinked = frame.type !== "message_consumed";
    let linkedRootResolved = false;
    let linkedRoot: LinkedTaskRoot | null = null;
    const resolveRoot = (): LinkedTaskRoot | null => {
      if (!linkedRootResolved) {
        linkedRootResolved = true;
        linkedRoot = allowLinked
          ? (this.relationFacts?.resolveLinkedTaskRoot(localParentTaskId) ??
            null)
          : null;
      }
      return linkedRoot;
    };

    let frameJson: string | null = null;
    let tasksFrame: string | null = null;
    let linkedFrame: string | null = null;

    for (const client of snapshot) {
      if (client.res.writableEnded || client.source === "link") continue;
      if (client.source === "tasks") {
        frameJson ??= JSON.stringify(frame);
        tasksFrame ??= `data: ${frameJson}\n\n`;
        this.writeFrame(client, tasksFrame);
        continue;
      }
      const root = resolveRoot();
      if (!root || client.tokenName !== root.remoteHost) continue;
      frameJson ??= JSON.stringify(frame);
      linkedFrame ??= `data: ${withRootField(frameJson, root.root)}\n\n`;
      this.writeFrame(client, linkedFrame);
    }
  }

  /**
   * Emit `resync` for one or more local parent task IDs to both `tasks`
   * subscribers (`{type:"resync", taskId}`) and matching `linked-tasks`
   * subscribers (`{type:"resync", root}`), coalesced per mount point within
   * this batch.
   */
  emitResync(taskIds: string | readonly string[]): void {
    const uniqueTaskIds = new Set(
      typeof taskIds === "string" ? [taskIds] : taskIds,
    );
    if (uniqueTaskIds.size === 0) return;
    const snapshot = [...this.clients.values()];
    if (snapshot.length === 0) return;

    let tasksFrames: string[] | null = null;
    let rootsByHost: Map<string, Set<string>> | null = null;

    for (const client of snapshot) {
      if (client.res.writableEnded || client.source === "link") continue;
      if (client.source === "tasks") {
        if (!tasksFrames) {
          tasksFrames = [];
          for (const taskId of uniqueTaskIds) {
            tasksFrames.push(
              `data: ${JSON.stringify({ type: "resync", taskId })}\n\n`,
            );
          }
        }
        for (const frame of tasksFrames) {
          this.writeFrame(client, frame);
        }
        continue;
      }
      if (!client.tokenName) continue;
      if (!rootsByHost) {
        rootsByHost = new Map();
        for (const taskId of uniqueTaskIds) {
          const linked = this.relationFacts?.resolveLinkedTaskRoot(taskId);
          if (!linked) continue;
          let roots = rootsByHost.get(linked.remoteHost);
          if (!roots) {
            roots = new Set();
            rootsByHost.set(linked.remoteHost, roots);
          }
          roots.add(linked.root);
        }
      }
      const roots = rootsByHost.get(client.tokenName);
      if (!roots) continue;
      for (const root of roots) {
        this.writeFrame(
          client,
          `data: ${JSON.stringify({ type: "resync", root })}\n\n`,
        );
      }
    }
  }

  /**
   * Emit `resync` to local `tasks` subscribers only (used when hub applies
   * list-affecting link facts such as `child_title` or `child_left`).
   */
  emitLocalResync(taskId: string): void {
    const snapshot = [...this.clients.values()];
    if (snapshot.length === 0) return;
    const frame = `data: ${JSON.stringify({ type: "resync", taskId })}\n\n`;
    for (const client of snapshot) {
      if (client.res.writableEnded || client.source !== "tasks") continue;
      this.writeFrame(client, frame);
    }
  }

  /** Get count of connected clients. */
  get size(): number {
    return this.clients.size;
  }
}
