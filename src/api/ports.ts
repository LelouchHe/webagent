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
  hasCompleted?(key: string, fingerprint: string, now?: number): boolean;
  complete(
    key: string,
    response: StoredOpResponse,
    expectedCreatedAt?: number,
  ): boolean;
}

// --- Task ID addressing & cross-host forwarding port ---

export const PARENTS_SCOPE_HEADER = "X-WebAgent-Parents";

export type TaskRoutingScope =
  { kind: "all" } | { kind: "subtree"; rootTaskId: string };

export interface TaskRoutingEdge {
  readonly host: string;
  readonly remoteTaskId: string;
  readonly localParentTaskId: string;
}

export type TaskRoutePlan =
  | { kind: "local" }
  | { kind: "forward"; edges: readonly TaskRoutingEdge[] }
  | { kind: "miss" };

export interface ForwardTaskRequestInput {
  readonly method: string;
  readonly url: string;
  readonly body?: Buffer;
  readonly contentType?: string;
  readonly clientOpId: string | null;
  readonly edges: readonly TaskRoutingEdge[];
  /**
   * Abort signal for upstream client disconnect. Checked before every hop and
   * during credential resolution (immediately before fetch) for all requests;
   * wired into the in-flight fetch only when `clientOpId === null`.
   */
  readonly signal?: AbortSignal;
}

export type ForwardTaskResponse =
  | {
      readonly kind: "terminal";
      readonly status: number;
      readonly contentType: string;
      readonly cacheControl?: string;
      readonly body: Buffer;
    }
  | { readonly kind: "miss" }
  | { readonly kind: "aborted" }
  | {
      readonly kind: "gateway_error";
      readonly status: 502 | 504;
      readonly code: "host_error" | "upstream_unauthorized";
      readonly error: string;
      readonly host: string;
    };

export interface ForwardHostRequestInput {
  readonly host: string;
  readonly method: string;
  readonly url: string;
  readonly signal?: AbortSignal;
}

export type ForwardHostResponse =
  | {
      readonly kind: "terminal";
      readonly status: number;
      readonly contentType: string;
      readonly cacheControl?: string;
      readonly body: Buffer;
    }
  | { readonly kind: "host_not_configured"; readonly host: string }
  | { readonly kind: "aborted" }
  | {
      readonly kind: "gateway_error";
      readonly status: 502 | 504;
      readonly code: "host_error" | "upstream_unauthorized";
      readonly error: string;
      readonly host: string;
    };

export interface TaskRoutePlanOptions {
  /**
   * When true and scope is `"all"`, a local tombstone resolves as `"local"` in
   * the same lookup (used by create to reject local tombstones as 400).
   */
  readonly treatUnscopedTombstoneAsLocal?: boolean;
}

export interface TaskRoutingPort {
  planRoute(
    taskId: string,
    scope: TaskRoutingScope,
    options?: TaskRoutePlanOptions,
  ): TaskRoutePlan;
  hasCandidateEdges(scope: TaskRoutingScope): boolean;
  rootTaskId(): string;
  forwardRequest(input: ForwardTaskRequestInput): Promise<ForwardTaskResponse>;
  forwardToHost(input: ForwardHostRequestInput): Promise<ForwardHostResponse>;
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
  kind: string;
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
