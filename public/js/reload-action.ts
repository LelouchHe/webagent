import * as api from "./api.ts";
import { addSystem } from "./render.ts";
import { state } from "./state.ts";

export function reloadCurrentAgent(): void {
  const requestedTaskId = state.taskId;
  if (!requestedTaskId) return;
  addSystem("Reloading agent…");
  api
    .reloadAgent(requestedTaskId)
    .then((res) => {
      if (state.taskId !== requestedTaskId) return;
      addSystem(`${res.agent.name} ${res.agent.version} reloaded.`);
    })
    .catch((err) => {
      if (state.taskId !== requestedTaskId) return;
      addSystem(
        `err: ${err instanceof Error ? err.message : "Failed to reload agent"}`,
      );
    });
}
