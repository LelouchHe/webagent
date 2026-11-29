import type { IncomingMessage, ServerResponse } from "node:http";

// --- HTTP ops persistence port (decouples http/ops-adapter from store/) ---

export type StoredOpHeaders = Record<string, string | string[]>;

export interface StoredOpResponse {
  status: number;
  headers: StoredOpHeaders;
  body: Buffer;
}

export type OpClaimResult =
  | { kind: "new"; createdAt: number }
  | { kind: "pending" }
  | { kind: "conflict" }
  | { kind: "replay"; response: StoredOpResponse };

export interface OpsPersistencePort {
  claim(key: string, fingerprint: string, now?: number): OpClaimResult;
  complete(
    key: string,
    response: StoredOpResponse,
    expectedCreatedAt?: number,
  ): boolean;
}

// --- Attachment metadata port ---

export interface InsertAttachmentInput {
  id: string;
  taskId: string;
  kind: "image" | "file";
  name: string;
  mime: string;
  size: number;
  realpath: string;
  width: number | null;
  height: number | null;
}

export interface AttachmentMetaRow {
  id: string;
  name: string;
  mime: string;
  size: number;
  width: number | null;
  height: number | null;
  kind: "image" | "file";
}

export interface AttachmentMetaPort {
  hasTask(taskId: string): boolean;
  /** Inserts attachment metadata and synchronously invalidates label cache. */
  insertAttachment(input: InsertAttachmentInput): AttachmentMetaRow;
  getAttachmentByFile(
    taskId: string,
    fileName: string,
  ): { mime: string; name: string } | undefined;
}

// --- Push subscription port ---

export interface PushSubscriptionPort {
  getPublicKey(): string;
  subscribe(input: {
    endpoint: string;
    auth: string;
    p256dh: string;
    clientId?: string;
  }): void;
  registerClient(clientId: string, endpoint: string): void;
  unsubscribe(endpoint: string): void;
}

// --- Client visibility coordinator port ---

export interface VisibilityCoordinatorPort {
  reportVisibility(clientId: string, taskIds: string[], rev: number): void;
}

// --- Host link sync owner port ---

export interface LinkSyncOwnerPort {
  read(host: string, after: number, limit?: number): unknown[];
  watch(
    host: string,
    after: number,
    observer: {
      entry(entry: { pos: number; prev: number; data: unknown }): void;
      heartbeat?(): void;
      closed?(error: unknown): void;
    },
  ): () => void;
  push(host: string, raw: unknown): { status: number; body: unknown };
}

// --- Pre-bound share route handler ---

export type ShareRouteHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  readBody: (req: IncomingMessage) => Promise<string>,
) => Promise<boolean>;
