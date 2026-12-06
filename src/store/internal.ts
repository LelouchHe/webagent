import type Database from "better-sqlite3";
import type { ExecutionBinding } from "../execution-authority.ts";
import type { CollaborationDeliveryStatus } from "../shared/delivery-status.ts";
import type {
  AgentSessionRow,
  CollaborationDeliveryRow,
  CollaborationMessageRow,
  EventRow,
  LinkApplyEffects,
  LinkInboundAssociation,
  OutboxRow,
  SystemDeliveryInput,
  TaskRow,
} from "./types.ts";

export interface InsertDeliveryMessageInput {
  id: string;
  deliveryId: string;
  sourceTaskId: string;
  recipientTaskId: string;
  sourceActor: "agent" | "system";
  body: string;
  sourceLabel?: string;
  idempotencyKey: string;
  createdAt: number;
  status: "queued" | "failed";
  failureReason?: string;
  inbound?: LinkInboundAssociation;
  projection: "source" | "target" | null;
}

export interface StoreInternal {
  readonly db: Database.Database;
  getRootTaskId(): string;
  isRootTaskId(taskId: string): boolean;
  writeBindings<T>(fn: () => T): T;
  writeOutbox<T>(fn: () => T): T;
  recordPendingOutboxEntry(row: OutboxRow): void;
  getTask(id: string): TaskRow | undefined;
  getLatestArchiveFact(id: string): {
    originalParentId: string;
    originalParentRemoteHost: string | null;
  } | null;
  getTaskIncludingDeleted(id: string): TaskRow | undefined;
  getTaskPath(id: string): string | undefined;
  getTaskLineage(id: string): string[] | undefined;
  getDescendantTaskIds(id: string): string[];
  listChildren(parentId: string): string[];
  getCurrentExecutionBinding(taskId: string): AgentSessionRow | undefined;
  currentBinding(taskId: string): ExecutionBinding | null;
  reparentChildrenToRoot(parentId: string): void;
  failOutstandingDeliveriesForDeletedTask(taskId: string): string[];
  broadcastDeliveryStatus(
    ids: readonly string[],
    options?: { suppressFailureNotice?: boolean },
  ): void;
  requireLiveTask(taskId: string): TaskRow;
  insertRootRow(cwd: string): void;
  insertBindingRow(
    taskId: string,
    agentId: string,
    agentSessionId: string,
  ): void;
  collectBindingChange(taskId: string, before: ExecutionBinding | null): void;
  saveEvent(
    taskId: string,
    type: string,
    data?: Record<string, unknown>,
    opts?: { from_ref?: string },
  ): EventRow;
  createSystemDelivery(input: SystemDeliveryInput): {
    message: CollaborationMessageRow;
    delivery: CollaborationDeliveryRow;
  };
  insertDeliveryMessage(input: InsertDeliveryMessageInput): void;
  enqueueTargetCollaboration(
    input: {
      sourceTaskId: string;
      targetTaskId: string;
      body: string;
      id?: string;
      deliveryId?: string;
      sourceLabel?: string;
      inbound?: LinkInboundAssociation;
    },
    record?: (result: { messageId: string; deliveryId: string }) => void,
  ): { messageId: string; deliveryId: string };
  getCollaborationDelivery(id: string): CollaborationDeliveryRow | undefined;
  getCollaborationMessage(id: string): CollaborationMessageRow | undefined;
  transitionDeliveryStatusInTransaction(
    deliveryId: string,
    expected: "queued" | "delivered",
    next: Exclude<CollaborationDeliveryStatus, "queued">,
    changedAt: number,
    failureReason?: string | null,
  ): boolean;
}

export function stringifyLinkData(data: unknown): string {
  const encoded: unknown = JSON.stringify(data);
  if (typeof encoded !== "string") {
    throw new Error("link_outbox_data_not_serializable");
  }
  return encoded;
}

export function emptyLinkApplyEffects(): LinkApplyEffects {
  return {
    drainTaskIds: [],
    deliveryStatusIds: [],
    outboxEntryIds: [],
    pushCursorPos: [],
    localResync: false,
  };
}

export interface StoreInternalFacade {
  readonly rootTaskId: string;
  isRootTaskId(taskId: string): boolean;
  getTask(id: string): TaskRow | undefined;
  getLatestArchiveFact(id: string): {
    originalParentId: string;
    originalParentRemoteHost: string | null;
  } | null;
  getTaskIncludingDeleted(id: string): TaskRow | undefined;
  getTaskPath(id: string): string | undefined;
  getTaskLineage(id: string): string[] | undefined;
  getDescendantTaskIds(id: string): string[];
  getCurrentExecutionBinding(taskId: string): AgentSessionRow | undefined;
  broadcastDeliveryStatus(
    ids: readonly string[],
    options?: { suppressFailureNotice?: boolean },
  ): void;
  saveEvent(
    taskId: string,
    type: string,
    data?: Record<string, unknown>,
    opts?: { from_ref?: string },
  ): EventRow;
  createSystemDelivery(input: SystemDeliveryInput): {
    message: CollaborationMessageRow;
    delivery: CollaborationDeliveryRow;
  };
  enqueueTargetCollaboration(
    input: {
      sourceTaskId: string;
      targetTaskId: string;
      body: string;
      id?: string;
      deliveryId?: string;
      sourceLabel?: string;
      inbound?: LinkInboundAssociation;
    },
    record?: (result: { messageId: string; deliveryId: string }) => void,
  ): { messageId: string; deliveryId: string };
  getCollaborationDelivery(id: string): CollaborationDeliveryRow | undefined;
  getCollaborationMessage(id: string): CollaborationMessageRow | undefined;
}

export interface StoreInternalWiring {
  readonly db: Database.Database;
  readonly facade: StoreInternalFacade;
  readonly tasks: {
    currentBinding(taskId: string): ExecutionBinding | null;
    listChildren(parentId: string): string[];
    reparentChildrenToRoot(parentId: string): void;
    requireLiveTask(taskId: string): TaskRow;
    insertRootRow(cwd: string): void;
    insertBindingRow(
      taskId: string,
      agentId: string,
      agentSessionId: string,
    ): void;
  };
  readonly getDeliveries: () => {
    failOutstandingDeliveriesForDeletedTask(taskId: string): string[];
    insertDeliveryMessage(input: InsertDeliveryMessageInput): void;
    transitionDeliveryStatusInTransaction(
      deliveryId: string,
      expected: "queued" | "delivered",
      next: Exclude<CollaborationDeliveryStatus, "queued">,
      changedAt: number,
      failureReason?: string | null,
    ): boolean;
  };
  writeBindings<T>(fn: () => T): T;
  writeOutbox<T>(fn: () => T): T;
  recordPendingOutboxEntry(row: OutboxRow): void;
  collectBindingChange(taskId: string, before: ExecutionBinding | null): void;
}

export function createStoreInternal(
  wiring: StoreInternalWiring,
): StoreInternal {
  const { db, facade, tasks, getDeliveries } = wiring;
  return {
    db,
    getRootTaskId: () => facade.rootTaskId,
    isRootTaskId: (taskId) => facade.isRootTaskId(taskId),
    writeBindings: (fn) => wiring.writeBindings(fn),
    writeOutbox: (fn) => wiring.writeOutbox(fn),
    recordPendingOutboxEntry: (row) => {
      wiring.recordPendingOutboxEntry(row);
    },
    getTask: (id) => facade.getTask(id),
    getLatestArchiveFact: (id) => facade.getLatestArchiveFact(id),
    getTaskIncludingDeleted: (id) => facade.getTaskIncludingDeleted(id),
    getTaskPath: (id) => facade.getTaskPath(id),
    getTaskLineage: (id) => facade.getTaskLineage(id),
    getDescendantTaskIds: (id) => facade.getDescendantTaskIds(id),
    listChildren: (parentId) => tasks.listChildren(parentId),
    getCurrentExecutionBinding: (taskId) =>
      facade.getCurrentExecutionBinding(taskId),
    currentBinding: (taskId) => tasks.currentBinding(taskId),
    reparentChildrenToRoot: (parentId) => {
      tasks.reparentChildrenToRoot(parentId);
    },
    failOutstandingDeliveriesForDeletedTask: (taskId) =>
      getDeliveries().failOutstandingDeliveriesForDeletedTask(taskId),
    broadcastDeliveryStatus: (ids, options) => {
      facade.broadcastDeliveryStatus(ids, options);
    },
    requireLiveTask: (taskId) => tasks.requireLiveTask(taskId),
    insertRootRow: (cwd) => {
      tasks.insertRootRow(cwd);
    },
    insertBindingRow: (taskId, agentId, agentSessionId) => {
      tasks.insertBindingRow(taskId, agentId, agentSessionId);
    },
    collectBindingChange: (taskId, before) => {
      wiring.collectBindingChange(taskId, before);
    },
    saveEvent: (taskId, type, data, opts) =>
      facade.saveEvent(taskId, type, data, opts),
    createSystemDelivery: (input) => facade.createSystemDelivery(input),
    insertDeliveryMessage: (input) => {
      getDeliveries().insertDeliveryMessage(input);
    },
    enqueueTargetCollaboration: (input, record) =>
      facade.enqueueTargetCollaboration(input, record),
    getCollaborationDelivery: (id) => facade.getCollaborationDelivery(id),
    getCollaborationMessage: (id) => facade.getCollaborationMessage(id),
    transitionDeliveryStatusInTransaction: (
      deliveryId,
      expected,
      next,
      changedAt,
      failureReason,
    ) =>
      getDeliveries().transitionDeliveryStatusInTransaction(
        deliveryId,
        expected,
        next,
        changedAt,
        failureReason,
      ),
  };
}
