import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  installCommittedEventTracker,
  type CommittedEventTracker,
} from "../event-egress.ts";
import { assertNotLegacyDatabase } from "../legacy-database.ts";
import {
  bindingsEqual,
  type BindingChange,
  type ExecutionBinding,
} from "../execution-authority.ts";
import type { TaskUpdateStatus } from "../shared/workflow-status.ts";
import { AttachmentsStore } from "./attachments.ts";
import { CollaborationMessagesStore } from "./collaboration-messages.ts";
import { DeliveriesStore } from "./deliveries.ts";
import { EventsStore } from "./events.ts";
import { InboxStore } from "./inbox.ts";
import { createStoreInternal } from "./internal.ts";
import { LinkApplyStore } from "./link-apply.ts";
import { LinkOutboxStore } from "./link-outbox.ts";
import { OpsStore } from "./ops.ts";
import { RemoteRelationsStore } from "./remote-relations.ts";
import {
  assertSupportedSchema,
  initializeSchema,
  resolveRootIdentity,
} from "./schema.ts";
import { SharesStore } from "./shares.ts";
import {
  TaskLifecycleStore,
  type TaskDeleteStoreOptions,
} from "./task-lifecycle.ts";
import { TasksStore } from "./tasks.ts";
import {
  emptyExecutionSlot,
  MessageNotFoundError,
  type CollaborationDeliveryStatusChange,
  type EventRow,
  type LinkRemoteRole,
  type MessageInput,
  type OutboxRow,
  type WorkflowStatus,
} from "./types.ts";

export * from "./types.ts";
export * from "./ops.ts";

type Observer<T> = (value: T) => void;

export class Store {
  private readonly db: Database.Database;
  private readonly dataDir: string;
  /** This database's Root; it changes only when an exit replaces the Root. */
  private rootId = "";
  private readonly tasks: TasksStore;
  private readonly events: EventsStore;
  private readonly deliveries: DeliveriesStore;
  private readonly shares: SharesStore;
  private readonly attachments: AttachmentsStore;
  private readonly inbox: InboxStore;
  private readonly remoteRelations: RemoteRelationsStore;
  private readonly linkOutbox: LinkOutboxStore;
  private readonly linkApply: LinkApplyStore;
  private readonly taskLifecycle: TaskLifecycleStore;
  private readonly collaborationMessages: CollaborationMessagesStore;
  readonly ops: OpsStore;
  private readonly deliveryStatusObservers: Observer<CollaborationDeliveryStatusChange>[] =
    [];
  private outboxWriteDepth = 0;
  private pendingOutboxEntries: OutboxRow[] = [];
  private readonly outboxObservers: Observer<readonly OutboxRow[]>[] = [];
  private readonly committedEvents: CommittedEventTracker;
  /**
   * Binding facts belong to the outermost successful commit, not to any one
   * recursive Store method. Every binding write registers its before/after
   * here; the batch flushes once the outermost scope commits and is discarded
   * (or rewound to the failing scope's checkpoint) when it rolls back.
   */
  private bindingWriteDepth = 0;
  private pendingBindingChanges: BindingChange[] = [];
  private readonly bindingObservers: Observer<readonly BindingChange[]>[] = [];

  get rootTaskId(): string {
    return this.rootId;
  }

  /**
   * True only for this database's Root. Ordinary creation, deletion, tombstone
   * reaping, and GC must refuse it; only the reset clears it in place.
   */
  isRootTaskId(taskId: string): boolean {
    return taskId === this.rootTaskId;
  }

  constructor(dataDir: string) {
    this.dataDir = dataDir;
    // Refuse an old-format database via read-only preflight before any writable
    // open (leaves webagent.db and any existing webagent.db-wal byte-identical;
    // SQLite may create/refresh a rebuildable -shm index for an uncheckpointed WAL).
    assertNotLegacyDatabase(dataDir);
    mkdirSync(dataDir, { recursive: true });
    this.db = new Database(join(dataDir, "webagent.db"));
    this.committedEvents = installCommittedEventTracker(this.db);

    this.tasks = new TasksStore(this.db, {
      getRootTaskId: () => this.rootTaskId,
      isRootTaskId: (taskId) => this.isRootTaskId(taskId),
      writeBindings: (fn) => this.writeBindings(fn),
      collectBindingChange: (taskId, before) => {
        this.collectBindingChange(taskId, before);
      },
      recordCommittedEvent: (row) => {
        this.committedEvents.record(row);
      },
      failOutstandingDeliveriesForDeletedTask: (taskId) =>
        this.deliveries.failOutstandingDeliveriesForDeletedTask(taskId),
      onLocalTaskDeleted: (id) => {
        this.remoteRelations.recordRemovedChildEdges(id);
      },
    });
    this.events = new EventsStore(this.db, {
      recordCommittedEvent: (row) => {
        this.committedEvents.record(row);
      },
    });
    this.shares = new SharesStore(this.db);
    this.attachments = new AttachmentsStore(this.db);
    this.inbox = new InboxStore(this.db);

    const internal = createStoreInternal({
      db: this.db,
      facade: this,
      tasks: this.tasks,
      getDeliveries: () => this.deliveries,
      writeBindings: (fn) => this.writeBindings(fn),
      writeOutbox: (fn) => this.writeOutbox(fn),
      recordPendingOutboxEntry: (row) => {
        this.pendingOutboxEntries.push(row);
      },
      collectBindingChange: (taskId, before) => {
        this.collectBindingChange(taskId, before);
      },
    });
    this.remoteRelations = new RemoteRelationsStore(internal);
    this.linkOutbox = new LinkOutboxStore(internal);
    this.deliveries = new DeliveriesStore(this.db, {
      writeOutbox: (fn) => this.writeOutbox(fn),
      enqueueOutboxInTransaction: (input) =>
        this.linkOutbox.enqueueOutboxInTransaction(input),
      requireLiveTask: (taskId) => this.tasks.requireLiveTask(taskId),
      saveEvent: (taskId, type, data, opts) =>
        this.saveEvent(taskId, type, data, opts),
      broadcastDeliveryStatus: (ids, options) => {
        this.broadcastDeliveryStatus(ids, options);
      },
    });
    this.linkApply = new LinkApplyStore(
      internal,
      this.linkOutbox,
      this.remoteRelations,
    );
    this.taskLifecycle = new TaskLifecycleStore(
      internal,
      this.remoteRelations,
      this.linkOutbox,
    );
    this.collaborationMessages = new CollaborationMessagesStore(internal);
    this.ops = new OpsStore(this.db);
    try {
      this.db.pragma("journal_mode = WAL");
      this.db.pragma("foreign_keys = ON");
      assertSupportedSchema(this.db, this.dataDir);
      initializeSchema(this.db);
      const root = resolveRootIdentity(this.db);
      this.remoteRelations.setHasExternalParents(root.hasExternalParents);
      this.rootId = root.rootTaskId;
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  /**
   * Subscribe to the binding facts of an outermost committed write. One
   * observer applies the whole batch to the generation ledger before any other
   * post-commit side effect runs.
   */
  onBindingsCommitted(
    observer: (changes: readonly BindingChange[]) => void,
  ): void {
    this.bindingObservers.push(observer);
  }

  onOutboxCommitted(observer: (entries: readonly OutboxRow[]) => void): void {
    this.outboxObservers.push(observer);
  }

  onRemoteChildEdgesCommitted(
    ...args: Parameters<RemoteRelationsStore["onRemoteChildEdgesCommitted"]>
  ) {
    return this.remoteRelations.onRemoteChildEdgesCommitted(...args);
  }

  onEventsCommitted(observer: (events: readonly EventRow[]) => void): void {
    this.committedEvents.onCommitted(observer);
  }

  private writeOutbox<T>(fn: () => T): T {
    const checkpoint = this.pendingOutboxEntries.length;
    this.outboxWriteDepth += 1;
    let result: T;
    try {
      result = this.remoteRelations.withEdgeCheckpoint(() =>
        this.db.transaction(fn)(),
      );
    } catch (error) {
      this.pendingOutboxEntries.length = checkpoint;
      this.outboxWriteDepth -= 1;
      if (this.outboxWriteDepth === 0) this.pendingOutboxEntries = [];
      throw error;
    }
    this.outboxWriteDepth -= 1;
    if (this.outboxWriteDepth === 0) this.flushOutboxEntries();
    return result;
  }

  private flushOutboxEntries(): void {
    const batch = this.pendingOutboxEntries;
    this.pendingOutboxEntries = [];
    if (batch.length > 0) {
      for (const observer of this.outboxObservers) observer(batch);
    }
    this.remoteRelations.flushEdgeChanges();
  }

  /**
   * Run `fn` as one binding-write scope. Nested scopes join the outer one, and
   * a failing scope rewinds the pending batch to the checkpoint it started at
   * so a rolled-back savepoint can never leak a fact into a later commit.
   */
  private writeBindings<T>(fn: () => T): T {
    const checkpoint = this.pendingBindingChanges.length;
    this.bindingWriteDepth += 1;
    let result: T;
    try {
      result = this.writeOutbox(fn);
    } catch (error) {
      this.pendingBindingChanges.length = checkpoint;
      this.bindingWriteDepth -= 1;
      if (this.bindingWriteDepth === 0) this.pendingBindingChanges = [];
      throw error;
    }
    this.bindingWriteDepth -= 1;
    if (this.bindingWriteDepth === 0) this.flushBindingChanges();
    return result;
  }

  /** Record one task's binding before/after; unchanged pairs are dropped. */
  private collectBindingChange(
    taskId: string,
    before: ExecutionBinding | null,
  ): void {
    const after = this.tasks.currentBinding(taskId);
    if (bindingsEqual(before, after)) return;
    this.pendingBindingChanges.push({ taskId, before, after });
  }

  private flushBindingChanges(): void {
    const batch = this.pendingBindingChanges;
    this.pendingBindingChanges = [];
    if (batch.length === 0) return;
    for (const observer of this.bindingObservers) observer(batch);
  }

  // ===== tasks & agent_sessions =====

  ensureRootTask(...args: Parameters<TasksStore["ensureRootTask"]>) {
    return this.tasks.ensureRootTask(...args);
  }

  createTask(...args: Parameters<TasksStore["createTask"]>) {
    return this.tasks.createTask(...args);
  }

  createExternalParentTask(
    ...args: Parameters<RemoteRelationsStore["createExternalParentTask"]>
  ) {
    return this.remoteRelations.createExternalParentTask(...args);
  }

  listRemoteChildren() {
    return this.remoteRelations.listRemoteChildren();
  }

  getRemoteChild(...args: Parameters<RemoteRelationsStore["getRemoteChild"]>) {
    return this.remoteRelations.getRemoteChild(...args);
  }

  getExternalParentId(taskId: string) {
    return this.remoteRelations.getExternalParentId(taskId);
  }

  getExternalParentLink(taskId: string) {
    return this.remoteRelations.getExternalParentLink(taskId);
  }

  getLatestInboundSourceLabel(
    ...args: Parameters<RemoteRelationsStore["getLatestInboundSourceLabel"]>
  ) {
    return this.remoteRelations.getLatestInboundSourceLabel(...args);
  }
  getRemoteChildTitle(p: string, r: string) {
    return this.remoteRelations.getRemoteChildTitle(p, r);
  }
  getRemoteChildCreationInfo(p: string, r: string) {
    return this.remoteRelations.getRemoteChildCreationInfo(p, r);
  }
  recordRemoteChild(
    ...args: Parameters<RemoteRelationsStore["recordRemoteChild"]>
  ) {
    return this.remoteRelations.recordRemoteChild(...args);
  }

  listTasks(...args: Parameters<TasksStore["listTasks"]>) {
    return this.tasks.listTasks(...args);
  }

  listArchivedTaskIds() {
    return this.tasks.listArchivedTaskIds();
  }

  getTask(id: string) {
    return this.tasks.getTask(id);
  }

  getParentTask(id: string) {
    return this.tasks.getParentTask(id);
  }

  sessionView(agentId: string) {
    return this.tasks.sessionView(agentId);
  }

  getAgentSessionId(taskId: string) {
    return this.tasks.getAgentSessionId(taskId);
  }

  getAgentSessionIdAt(taskId: string, agentId: string) {
    return this.tasks.getAgentSessionIdAt(taskId, agentId);
  }

  getTaskId(agentId: string, agentSessionId: string) {
    return this.tasks.getTaskId(agentId, agentSessionId);
  }

  getAgentSessionBindingFor(taskId: string, agentId: string) {
    return this.tasks.getAgentSessionBindingFor(taskId, agentId);
  }

  getCurrentExecutionBinding(taskId: string) {
    return this.tasks.getCurrentExecutionBinding(taskId);
  }

  attachAgentSession(...args: Parameters<TasksStore["attachAgentSession"]>) {
    return this.tasks.attachAgentSession(...args);
  }

  replaceAgentSession(...args: Parameters<TasksStore["replaceAgentSession"]>) {
    return this.tasks.replaceAgentSession(...args);
  }

  detachAgentSession(taskId: string) {
    return this.tasks.detachAgentSession(taskId);
  }

  hasBinding(taskId: string) {
    return this.tasks.hasBinding(taskId);
  }

  getBindingAgent(taskId: string) {
    return this.tasks.getBindingAgent(taskId);
  }

  isArchivedTask(id: string) {
    return this.tasks.isArchivedTask(id);
  }

  getTaskIncludingDeleted(id: string) {
    return this.tasks.getTaskIncludingDeleted(id);
  }

  getTaskLineage(id: string) {
    return this.tasks.getTaskLineage(id);
  }

  getTaskPath(id: string) {
    return this.tasks.getTaskPath(id);
  }

  listChildren(parentId: string) {
    return this.tasks.listChildren(parentId);
  }

  getDescendantTaskIds(rootId: string) {
    return this.tasks.getDescendantTaskIds(rootId);
  }

  hasActiveShare(taskId: string) {
    return this.shares.hasActiveShare(taskId);
  }

  /**
   * Exit the Root: replace it with a fresh Root and delete the old one's
   * whole tree, as one transaction.
   *
   * The new Root keeps what describes the workspace (directory, title, saved
   * model, and the agent it runs on, as an empty execution slot to materialize)
   * and starts with nothing else, like any new task. The pointer moves before
   * the old tree is deleted, so the ordinary delete applies unchanged: the old
   * Root is no longer protected, a share-backed task in it survives as a
   * tombstone under the *new* Root, and every removed execution is reported for
   * retirement.
   *
   * `expectedRootId` is the Root the caller locked and checked. Replacing is
   * destructive, so it never retargets: if another exit already replaced that
   * Root, this refuses instead of deleting the Root that exit just created.
   */
  replaceRoot(expectedRootId: string, options?: TaskDeleteStoreOptions) {
    const oldId = this.rootTaskId;
    if (oldId !== expectedRootId) {
      throw new Error(`Root ${expectedRootId} was already replaced`);
    }
    const old = this.getTaskIncludingDeleted(oldId);
    if (!old) throw new Error("Root task not found");
    const newId = randomUUID();
    try {
      const affected = this.writeBindings(() => {
        const binding = this.tasks.currentBinding(oldId);
        const now = Date.now();
        this.db
          .prepare(
            `INSERT INTO tasks
             (id, cwd, source, parent_id, title, model, reasoning_effort, created_at, last_active_at)
             VALUES (?, ?, 'root', NULL, ?, ?, ?, ?, ?)`,
          )
          .run(
            newId,
            old.cwd,
            old.title ?? "root",
            old.model,
            old.reasoning_effort,
            now,
            now,
          );
        if (binding) {
          this.tasks.insertBindingRow(
            newId,
            binding.agentId,
            emptyExecutionSlot(newId),
          );
          this.collectBindingChange(newId, null);
        }
        this.db
          .prepare("UPDATE workspace SET root_task_id = ? WHERE id = 1")
          .run(newId);
        this.rootId = newId;
        return this.taskLifecycle.deleteTaskInScope(oldId, options).affected;
      });
      return { rootTaskId: newId, affected };
    } catch (error) {
      // Nothing committed: the old Root is still the Root.
      this.rootId = oldId;
      throw error;
    }
  }

  archiveTask(id: string) {
    return this.taskLifecycle.archiveTask(id);
  }

  unarchiveTask(id: string, options?: TaskDeleteStoreOptions) {
    return this.taskLifecycle.unarchiveTask(id, options);
  }

  deleteTask(id: string, options?: TaskDeleteStoreOptions) {
    return this.taskLifecycle.deleteTask(id, options);
  }

  reapTombstoneIfOrphaned(taskId: string): boolean {
    return this.taskLifecycle.reapTombstoneIfOrphaned(taskId);
  }

  revokeShareAndReap(token: string): {
    revoked: boolean;
    reaped: boolean;
    taskId: string | null;
  } {
    const result = this.db.transaction(() => {
      const row = this.getShareByToken(token);
      if (!row) {
        return {
          revoked: false,
          reaped: false,
          taskId: null,
          failedDeliveryIds: [],
        };
      }
      if (!this.revokeShare(token)) {
        return {
          revoked: false,
          reaped: false,
          taskId: row.task_id,
          failedDeliveryIds: [],
        };
      }
      const reaped = this.taskLifecycle.reapTombstoneIfOrphanedTransaction(
        row.task_id,
      );
      return {
        revoked: true,
        reaped: reaped !== null,
        taskId: row.task_id,
        failedDeliveryIds: reaped?.failedDeliveryIds ?? [],
      };
    })();
    this.broadcastDeliveryStatus(result.failedDeliveryIds);
    return {
      revoked: result.revoked,
      reaped: result.reaped,
      taskId: result.taskId,
    };
  }

  deleteEmptyTasks(minAgeS: number) {
    return this.tasks.deleteEmptyTasks(minAgeS);
  }

  updateTaskTitle(id: string, title: string) {
    this.taskLifecycle.updateTaskTitle(id, title);
  }

  updateTaskWorkflowStatus(id: string, status: WorkflowStatus) {
    this.tasks.updateTaskWorkflowStatus(id, status);
  }

  updateTaskLastActive(id: string) {
    this.tasks.updateTaskLastActive(id);
  }

  getPendingCompactSummary(id: string) {
    return this.tasks.getPendingCompactSummary(id);
  }

  saveCompactSummary(taskId: string, summary: string) {
    return this.tasks.saveCompactSummary(taskId, summary);
  }

  clearPendingCompactSummary(id: string, expected?: string) {
    return this.tasks.clearPendingCompactSummary(id, expected);
  }

  updateTaskConfig(id: string, configId: string, value: string | null) {
    this.tasks.updateTaskConfig(id, configId, value);
  }

  // ===== events =====

  saveEvent(...args: Parameters<EventsStore["saveEvent"]>) {
    return this.events.saveEvent(...args);
  }

  getEvent(taskId: string, seq: number) {
    return this.events.getEvent(taskId, seq);
  }

  findToolCallTitle(taskId: string, id: string) {
    return this.events.findToolCallTitle(taskId, id);
  }

  getEvents(...args: Parameters<EventsStore["getEvents"]>) {
    return this.events.getEvents(...args);
  }

  getEventCount(...args: Parameters<EventsStore["getEventCount"]>) {
    return this.events.getEventCount(...args);
  }

  getLastEventSeq(taskId: string) {
    return this.events.getLastEventSeq(taskId);
  }

  getLatestEventTimes(taskIds: readonly string[]) {
    return this.events.getLatestEventTimes(taskIds);
  }

  hasInterruptedTurn(taskId: string) {
    return this.events.hasInterruptedTurn(taskId);
  }

  // ===== push subscriptions, recent paths & inbox messages =====

  saveSubscription(endpoint: string, auth: string, p256dh: string) {
    this.inbox.saveSubscription(endpoint, auth, p256dh);
  }

  removeSubscription(endpoint: string) {
    this.inbox.removeSubscription(endpoint);
  }

  getAllSubscriptions() {
    return this.inbox.getAllSubscriptions();
  }

  touchRecentPath(cwd: string) {
    this.inbox.touchRecentPath(cwd);
  }

  listRecentPaths(...args: Parameters<InboxStore["listRecentPaths"]>) {
    return this.inbox.listRecentPaths(...args);
  }

  deleteRecentPath(cwd: string) {
    this.inbox.deleteRecentPath(cwd);
  }

  createMessage(input: MessageInput) {
    this.inbox.createMessage(input);
  }

  getMessage(id: string) {
    return this.inbox.getMessage(id);
  }

  listUnprocessed() {
    return this.inbox.listUnprocessed();
  }

  countUnprocessed() {
    return this.inbox.countUnprocessed();
  }

  deleteMessage(id: string) {
    return this.inbox.deleteMessage(id);
  }

  deleteOlderThan(thresholdMs: number) {
    return this.inbox.deleteOlderThan(thresholdMs);
  }

  findBySupersede(to_ref: string, dedup_key: string | null) {
    return this.inbox.findBySupersede(to_ref, dedup_key);
  }

  /**
   * Atomically move a pending message into an existing task. Task
   * lifecycle belongs to SessionManager because ACP creation is asynchronous
   * and cannot participate in this SQLite transaction.
   */
  consumeMessageTx(
    messageId: string,
    taskId: string,
  ): { taskId: string; alreadyConsumed: boolean } {
    const existing = this.findConsumedMessageTask(messageId);
    if (existing) {
      return { taskId: existing, alreadyConsumed: true };
    }

    const row = this.getMessage(messageId);
    if (!row) {
      throw new MessageNotFoundError(messageId);
    }

    const tx = this.db.transaction(() => {
      this.saveEvent(
        taskId,
        "message",
        {
          message_id: row.id,
          from_ref: row.from_ref,
          from_label: row.from_label,
          title: row.title,
          body: row.body,
          cwd: row.cwd,
        },
        { from_ref: row.from_ref },
      );
      const del = this.db
        .prepare("DELETE FROM inbox_messages WHERE id = ?")
        .run(messageId);
      if (del.changes === 0) {
        throw new MessageNotFoundError(messageId);
      }
    });
    tx();

    return { taskId, alreadyConsumed: false };
  }

  findConsumedMessageTask(messageId: string) {
    return this.inbox.findConsumedMessageTask(messageId);
  }

  // ===== collaboration messages & deliveries =====

  /**
   * Register the one observer for delivery status changes. Every in-process
   * status write goes through the delivery methods below, so a sender's live
   * mark cannot silently miss archive, clear, deletion, or prompt failure.
   */
  onDeliveryStatusChanged(
    observer: (change: CollaborationDeliveryStatusChange) => void,
  ): void {
    this.deliveryStatusObservers.push(observer);
  }

  broadcastDeliveryStatus(
    ids: readonly string[],
    options: { suppressFailureNotice?: boolean } = {},
  ): void {
    if (ids.length === 0 || this.deliveryStatusObservers.length === 0) return;
    const changes = this.deliveries.loadDeliveryStatusChanges(ids, options);
    for (const change of changes) {
      for (const observer of this.deliveryStatusObservers) observer(change);
    }
  }

  enqueueOutbox(...args: Parameters<LinkOutboxStore["enqueueOutbox"]>) {
    return this.linkOutbox.enqueueOutbox(...args);
  }

  applyLinkPushOperation(
    ...args: Parameters<LinkApplyStore["applyLinkPushOperation"]>
  ) {
    return this.linkApply.applyLinkPushOperation(...args);
  }

  enqueueLinkMessage(
    ...args: Parameters<LinkOutboxStore["enqueueLinkMessage"]>
  ) {
    return this.linkOutbox.enqueueLinkMessage(...args);
  }

  enqueueLinkReport(...args: Parameters<LinkOutboxStore["enqueueLinkReport"]>) {
    return this.linkOutbox.enqueueLinkReport(...args);
  }

  getOutboxCursor(role: LinkRemoteRole, host: string) {
    return this.linkOutbox.getOutboxCursor(role, host);
  }

  applyLinkFeedOperation(
    ...args: Parameters<LinkApplyStore["applyLinkFeedOperation"]>
  ) {
    return this.linkApply.applyLinkFeedOperation(...args);
  }

  listOutbox(...args: Parameters<LinkOutboxStore["listOutbox"]>) {
    return this.linkOutbox.listOutbox(...args);
  }

  getOutbox(entryId: string) {
    return this.linkOutbox.getOutbox(entryId);
  }

  getOutboxPushCursor(role: LinkRemoteRole, host: string) {
    return this.linkOutbox.getOutboxPushCursor(role, host);
  }

  advanceOutboxPushCursor(
    ...args: Parameters<LinkOutboxStore["advanceOutboxPushCursor"]>
  ) {
    return this.linkOutbox.advanceOutboxPushCursor(...args);
  }

  rejectOutboxHead(...args: Parameters<LinkApplyStore["rejectOutboxHead"]>) {
    return this.linkApply.rejectOutboxHead(...args);
  }

  getPendingOutboxTimeoutState(role: LinkRemoteRole, host: string) {
    return this.linkOutbox.getPendingOutboxTimeoutState(role, host);
  }

  getOutboxHead(role: LinkRemoteRole, host: string) {
    return this.linkOutbox.getOutboxHead(role, host);
  }

  failOutboxMessageOnTimeout(
    ...args: Parameters<LinkApplyStore["failOutboxMessageOnTimeout"]>
  ) {
    return this.linkApply.failOutboxMessageOnTimeout(...args);
  }

  createCollaborationMessage(
    ...args: Parameters<
      CollaborationMessagesStore["createCollaborationMessage"]
    >
  ) {
    return this.collaborationMessages.createCollaborationMessage(...args);
  }

  createOrReplayCollaborationMessage(
    ...args: Parameters<CollaborationMessagesStore["createOrReplay"]>
  ) {
    return this.collaborationMessages.createOrReplay(...args);
  }

  enqueueTargetCollaboration(
    ...args: Parameters<DeliveriesStore["enqueueTargetCollaboration"]>
  ) {
    return this.deliveries.enqueueTargetCollaboration(...args);
  }

  enqueueReportDelivery(
    ...args: Parameters<DeliveriesStore["enqueueReportDelivery"]>
  ) {
    return this.deliveries.enqueueReportDelivery(...args);
  }

  recordCallerSend(...args: Parameters<DeliveriesStore["recordCallerSend"]>) {
    this.deliveries.recordCallerSend(...args);
  }

  createSystemDelivery(
    ...args: Parameters<DeliveriesStore["createSystemDelivery"]>
  ) {
    return this.deliveries.createSystemDelivery(...args);
  }

  getRuntimeMessageKind(
    ...args: Parameters<DeliveriesStore["getRuntimeMessageKind"]>
  ) {
    return this.deliveries.getRuntimeMessageKind(...args);
  }

  /**
   * Atomically record an Agent workflow update and, when a bound account
   * target is supplied, its directed account message. The endpoint is passed
   * in rather than re-read from the mutable current `parent_id`, so a
   * correlated settlement always reports to the stored obligation source even
   * if the tree changed after arming.
   */
  recordAgentWorkflowUpdate(
    taskId: string,
    status: TaskUpdateStatus,
    body: string,
    accountTargetTaskId: string | null,
    reason: "settled" | "fallback" | "waiting",
    record?: () => void,
  ): {
    event: EventRow;
  } {
    return this.writeOutbox(() => {
      this.tasks.requireLiveTask(taskId);
      this.db
        .prepare("UPDATE tasks SET workflow_status = ? WHERE id = ?")
        .run(status, taskId);
      const event = this.saveEvent(
        taskId,
        "task_update",
        {
          status,
          body,
          reason,
          sourceTaskId: taskId,
          targetTaskId: accountTargetTaskId,
        },
        { from_ref: "agent" },
      );
      record?.();
      return { event };
    });
  }

  getCollaborationMessage(id: string) {
    return this.deliveries.getCollaborationMessage(id);
  }

  listCollaborationProjections(messageId: string) {
    return this.deliveries.listCollaborationProjections(messageId);
  }

  getCollaborationDelivery(id: string) {
    return this.deliveries.getCollaborationDelivery(id);
  }

  getCollaborationDeliveriesForMessages(messageIds: readonly string[]) {
    return this.deliveries.getCollaborationDeliveriesForMessages(messageIds);
  }

  hasQueuedDispatchToChild(sourceTaskId: string) {
    return this.deliveries.hasQueuedDispatchToChild(sourceTaskId);
  }

  countQueuedDeliveries(recipientTaskId: string) {
    return this.deliveries.countQueuedDeliveries(recipientTaskId);
  }

  claimQueuedDeliveries(recipientTaskId: string) {
    return this.deliveries.claimQueuedDeliveries(recipientTaskId);
  }

  failRejectedDeliveries(
    ...args: Parameters<DeliveriesStore["failRejectedDeliveries"]>
  ) {
    this.deliveries.failRejectedDeliveries(...args);
  }

  failQueuedDeliveries(
    ...args: Parameters<DeliveriesStore["failQueuedDeliveries"]>
  ) {
    return this.deliveries.failQueuedDeliveries(...args);
  }

  failOutstandingDeliveriesForTaskClear(taskId: string) {
    return this.deliveries.failOutstandingDeliveriesForTaskClear(taskId);
  }

  failedDeliveryIdsForRecipient(
    ...args: Parameters<DeliveriesStore["failedDeliveryIdsForRecipient"]>
  ) {
    return this.deliveries.failedDeliveryIdsForRecipient(...args);
  }

  // ===== attachments =====

  insertAttachment(...args: Parameters<AttachmentsStore["insertAttachment"]>) {
    return this.attachments.insertAttachment(...args);
  }

  countAttachments(taskId: string, kind: string) {
    return this.attachments.countAttachments(taskId, kind);
  }

  listAttachmentsBySize(taskId: string, kind: string, size: number) {
    return this.attachments.listAttachmentsBySize(taskId, kind, size);
  }

  getAttachment(taskId: string, id: string) {
    return this.attachments.getAttachment(taskId, id);
  }

  listAttachmentRealpaths(taskId: string) {
    return this.attachments.listAttachmentRealpaths(taskId);
  }

  listAttachmentLabels(taskId: string) {
    return this.attachments.listAttachmentLabels(taskId);
  }

  getAttachmentByFile(taskId: string, file: string) {
    return this.attachments.getAttachmentByFile(taskId, file);
  }

  close(): void {
    this.db.close();
  }

  // ===== shares & owner_prefs =====

  insertSharePreview(...args: Parameters<SharesStore["insertSharePreview"]>) {
    return this.shares.insertSharePreview(...args);
  }

  findActivePreviewByTask(taskId: string) {
    return this.shares.findActivePreviewByTask(taskId);
  }

  getShareByToken(token: string) {
    return this.shares.getShareByToken(token);
  }

  activateShare(...args: Parameters<SharesStore["activateShare"]>) {
    return this.shares.activateShare(...args);
  }

  revokeShare(token: string) {
    return this.shares.revokeShare(token);
  }

  updateShareOwnerLabel(token: string, label: string | null) {
    return this.shares.updateShareOwnerLabel(token, label);
  }

  updateShareDisplayName(token: string, name: string | null) {
    return this.shares.updateShareDisplayName(token, name);
  }

  listOwnerShares() {
    return this.shares.listOwnerShares();
  }

  touchShareAccessed(token: string) {
    return this.shares.touchShareAccessed(token);
  }

  pruneStalePreviews(now?: number) {
    return this.shares.pruneStalePreviews(now);
  }

  getOwnerPref(key: string) {
    return this.shares.getOwnerPref(key);
  }

  setOwnerPref(key: string, value: string) {
    this.shares.setOwnerPref(key, value);
  }

  clearOwnerPref(key: string) {
    this.shares.clearOwnerPref(key);
  }
}
