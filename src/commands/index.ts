import type { TaskOps } from "../api/index.ts";
import type { TaskHost } from "../host/api.ts";
import { createTaskCollaborationCommands } from "./collaboration.ts";
import { createDirectoryOps } from "./directory.ts";
import { createTaskLifecycleCommands } from "./lifecycle.ts";
import { createTaskPhasedCommands } from "./phased.ts";
import { createTaskReadCommands } from "./reads.ts";
import { createTaskWriteCommands } from "./writes.ts";

export { createDirectoryOps };

/**
 * Core command factories facing `server.ts`.
 *
 * Execution depends solely on the injected neutral Host ports (`TaskHost`,
 * `DirectoryHost`); `src/commands/` cannot import `store/`, `task/`, concrete
 * `host/` implementations, or unscoped helpers (enforced by ESLint).
 */
export function createTaskOps(host: TaskHost): TaskOps {
  return {
    ...createTaskReadCommands(host),
    ...createTaskWriteCommands(host),
    ...createTaskPhasedCommands(host),
    ...createTaskLifecycleCommands(host),
    ...createTaskCollaborationCommands(host),
  };
}
