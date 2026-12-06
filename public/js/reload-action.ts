import * as api from "./api.ts";
import { addSystem } from "./render.ts";
import { state } from "./state.ts";

export function reloadCurrentAgent(): void {
  addSystem("Reloading agent…");
  const requestedTaskId = state.taskId;
  const taskId = requestedTaskId ?? undefined;
  api
    .reloadAgent(taskId)
    .then((res) => {
      if (state.taskId !== requestedTaskId) return;
      const label = res.agents
        .map((agent) => `${agent.name} ${agent.version}`)
        .join(", ");
      addSystem(`${label || "Agent"} reloaded.`);
    })
    .catch((err) => {
      if (state.taskId !== requestedTaskId) return;
      addSystem(
        `err: ${err instanceof Error ? err.message : "Failed to reload agent"}`,
      );
    });
}
