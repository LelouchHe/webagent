import type { ChildProcess } from "node:child_process";
import { spawn } from "node:child_process";

const IS_WIN = process.platform === "win32";

/** How long a bash run gets to exit after SIGINT before it is killed. */
export const BASH_STOP_GRACE_MS = 3000;
/** Hard bound on waiting for a bash run to report `close`. */
export const BASH_STOP_LIMIT_MS = 8000;

export function interruptBashProc(
  proc: ChildProcess | undefined,
  force = false,
): void {
  if (!proc) return;
  if (IS_WIN && typeof proc.pid === "number") {
    // Windows: kill entire process tree since there are no process groups
    spawn("taskkill", ["/T", "/F", "/PID", String(proc.pid)]).unref();
    return;
  }
  if (typeof proc.pid === "number") {
    try {
      process.kill(-proc.pid, force ? "SIGKILL" : "SIGINT");
      return;
    } catch {
      // Fall through to direct child kill when the process is not a group leader.
    }
  }
  proc.kill(force ? "SIGKILL" : "SIGINT");
}

/**
 * Ask one bash run to stop, and make the request bounded: if the same process
 * is still alive after the grace period it is killed outright. The handle stays
 * registered until the run reports `close`, so a cancel, reload, or shutdown can
 * always reach it in the meantime.
 */
export function requestBashStop(proc: ChildProcess | undefined): void {
  if (!proc) return;
  interruptBashProc(proc);
  const escalate = setTimeout(() => {
    if (proc.exitCode !== null || proc.signalCode !== null) return;
    interruptBashProc(proc, true);
  }, BASH_STOP_GRACE_MS);
  (escalate as { unref?: () => void }).unref?.();
}

/** Wait (bounded) for one bash run to close; escalates to SIGKILL. */
function collectBashProc(proc: ChildProcess | undefined): Promise<void> {
  if (!proc) return Promise.resolve();
  if (proc.exitCode !== null || proc.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(grace);
      clearTimeout(limit);
      proc.off("close", finish);
      resolve();
    };
    const grace = setTimeout(() => {
      if (!settled) interruptBashProc(proc, true);
    }, BASH_STOP_GRACE_MS);
    const limit = setTimeout(finish, BASH_STOP_LIMIT_MS);
    (grace as { unref?: () => void }).unref?.();
    (limit as { unref?: () => void }).unref?.();
    proc.once("close", finish);
  });
}

export interface TaskBashDeps {
  runningBashProcs: Map<string, ChildProcess>;
  taskIdsForAgent(agentId: string): string[];
}

export class TaskBashController {
  private readonly deps: TaskBashDeps;

  constructor(deps: TaskBashDeps) {
    this.deps = deps;
  }

  /**
   * Ask this task's bash run to stop. The handle stays registered until the
   * process closes, so a repeated cancel or a later teardown can still reach it.
   */
  requestBashStop(taskId: string): void {
    requestBashStop(this.deps.runningBashProcs.get(taskId));
  }

  /** Stop this task's bash run and wait (bounded) until it has closed. */
  async stopBashProc(taskId: string): Promise<void> {
    const proc = this.deps.runningBashProcs.get(taskId);
    if (!proc) return;
    requestBashStop(proc);
    await collectBashProc(proc);
  }

  /** Stop every bash run this agent's tasks own, bounded and collected. */
  async stopBashForAgent(agentId: string): Promise<void> {
    const ids = this.deps
      .taskIdsForAgent(agentId)
      .filter((id) => this.deps.runningBashProcs.has(id));
    await Promise.all(ids.map((id) => this.stopBashProc(id)));
  }

  /**
   * Release a bash handle when its process closes. Identity-checked: a late
   * `close` from a replaced run must never drop the task's current one.
   */
  releaseBashProc(taskId: string, proc: ChildProcess | undefined): boolean {
    if (this.deps.runningBashProcs.get(taskId) !== proc) return false;
    this.deps.runningBashProcs.delete(taskId);
    return true;
  }

  /** Kill all running bash processes (for shutdown). */
  killAllBashProcs(): void {
    const forceSignal = process.platform === "win32" ? undefined : "SIGKILL";
    for (const [, proc] of this.deps.runningBashProcs) proc.kill(forceSignal);
    this.deps.runningBashProcs.clear();
  }
}
