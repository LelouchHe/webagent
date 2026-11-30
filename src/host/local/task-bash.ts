import type { ChildProcess } from "node:child_process";
import { spawn } from "node:child_process";
import type {
  BashBodyReadResult,
  CancelBashResult,
  StartBashResult,
  TaskBashService,
} from "../../api/index.ts";
import type { Store } from "../../store/index.ts";
import { errorMessage, type AgentEvent } from "../../types.ts";

const IS_WIN = process.platform === "win32";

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
