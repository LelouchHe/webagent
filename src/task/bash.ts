import type { ChildProcess } from "node:child_process";
import { spawn } from "node:child_process";
import type {
  BashBodyReadResult,
  CancelBashResult,
  StartBashResult,
  TaskBashService,
} from "../api/index.ts";
import type { Store } from "../store/index.ts";
import { errorMessage, type AgentEvent } from "../types.ts";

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

export interface TaskBashServiceDeps {
  store: Store;
  tasks?: {
    readonly runningBashProcs: Map<string, ChildProcess>;
    getTaskCwd(taskId: string): string;
    syncBusy(taskId: string): void;
    releaseBashProc(taskId: string, proc: ChildProcess | undefined): boolean;
    requestBashStop(taskId: string): void;
  };
  bashOutputLimit: number;
  broadcast: (event: AgentEvent) => void;
}

export function createTaskBashService(
  deps: TaskBashServiceDeps,
): TaskBashService {
  const { store, tasks, bashOutputLimit, broadcast } = deps;

  return {
    async startBash(
      taskId: string,
      readInput: () => Promise<BashBodyReadResult>,
    ): Promise<StartBashResult> {
      const task = store.getTask(taskId);
      if (!task) return { kind: "not_found" };
      if (!tasks) return { kind: "manager_unavailable" };
      if (tasks.runningBashProcs.has(taskId)) {
        return { kind: "already_running" };
      }

      const parsed = await readInput();
      if (parsed.kind === "invalid_json") {
        return { kind: "invalid_input", message: "Invalid JSON" };
      }
      if (parsed.kind === "invalid_input") {
        return { kind: "invalid_input", message: parsed.message };
      }
      if (!parsed.command) {
        return {
          kind: "invalid_input",
          message: "Missing required field: command",
        };
      }

      const cwd = tasks.getTaskCwd(taskId);
      store.saveEvent(
        taskId,
        "bash_command",
        { command: parsed.command },
        { from_ref: "user" },
      );

      const shell = IS_WIN
        ? (process.env.COMSPEC ?? "cmd.exe")
        : (process.env.SHELL ?? "bash");
      const shellArgs = IS_WIN
        ? ["/s", "/c", parsed.command]
        : ["-c", parsed.command];
      const child = spawn(shell, shellArgs, {
        cwd,
        detached: !IS_WIN,
        env: { ...process.env, TERM: "dumb" },
        stdio: ["ignore", "pipe", "pipe"],
      });
      tasks.runningBashProcs.set(taskId, child);
      tasks.syncBusy(taskId);
      let output = "";
      let outputTruncated = false;

      const onData = (stream: string) => (chunk: Buffer) => {
        const text = chunk.toString();
        if (!outputTruncated) {
          output += text;
          if (output.length > bashOutputLimit) {
            output = output.slice(-bashOutputLimit);
            outputTruncated = true;
          }
        } else {
          output = (output + text).slice(-bashOutputLimit);
        }
        const bashOutEvent = {
          type: "bash_output",
          taskId,
          text,
          stream,
        } as AgentEvent;
        broadcast(bashOutEvent);
      };
      child.stdout.on("data", onData("stdout"));
      child.stderr.on("data", onData("stderr"));

      child.on("close", (code, signal) => {
        tasks.releaseBashProc(taskId, child);
        tasks.syncBusy(taskId);
        const stored = outputTruncated ? "[truncated]\n" + output : output;
        store.saveEvent(
          taskId,
          "bash_result",
          { output: stored, code, signal },
          { from_ref: "system" },
        );
        const bashDoneEvent = {
          type: "bash_done",
          taskId,
          code,
          signal,
        } as AgentEvent;
        broadcast(bashDoneEvent);
      });

      child.on("error", (err) => {
        tasks.releaseBashProc(taskId, child);
        tasks.syncBusy(taskId);
        const errMsg = errorMessage(err);
        store.saveEvent(
          taskId,
          "bash_result",
          { output: errMsg, code: -1, signal: null },
          { from_ref: "system" },
        );
        const bashErrEvent = {
          type: "bash_done",
          taskId,
          code: -1,
          signal: null,
          error: errMsg,
        } as AgentEvent;
        broadcast(bashErrEvent);
      });

      return { kind: "accepted" };
    },

    cancelBash(taskId: string): CancelBashResult {
      const task = store.getTask(taskId);
      if (!task) return { kind: "not_found" };
      // Ask the run to stop with a bounded escalation; the handle stays
      // registered until the process actually closes.
      tasks?.requestBashStop(taskId);
      return { kind: "ok" };
    },
  };
}
