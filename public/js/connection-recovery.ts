export interface ConnectionRecoveryInput {
  readonly resumeNavigation: boolean;
  readonly pendingTaskId: string | null;
  readonly activeTaskId: string | null;
  readonly taskId: string | null;
  readonly hasConsumer: boolean;
  readonly sendVisibility: boolean;
  readonly forceRestart: boolean;
  navigate(taskId: string): Promise<void>;
  visibility(): void;
  start(taskId: string): void;
  gate(): void;
  beforeStart?(taskId: string): void;
}

export function runConnectionRecovery(input: ConnectionRecoveryInput): void {
  if (input.resumeNavigation && input.pendingTaskId !== null) {
    void input.navigate(input.pendingTaskId);
    return;
  }
  const taskId = input.activeTaskId ?? input.taskId;
  if (taskId === null || taskId !== input.taskId) return;
  if (input.sendVisibility) input.visibility();
  if (!input.hasConsumer || input.forceRestart) {
    input.beforeStart?.(taskId);
    input.start(taskId);
  } else {
    input.gate();
  }
}
