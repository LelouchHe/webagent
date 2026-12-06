import * as api from "./api.ts";
import { addSystem } from "./render.ts";
import { state } from "./state.ts";

export function reloadCurrentAgent(): void {
  addSystem("Reloading agent…");
  const taskId = state.taskId ?? undefined;
  api
    .reloadAgent(taskId)
    .then(() => {
      addSystem("Agent reloaded.");
    })
    .catch((err) => {
      addSystem(
        `err: ${err instanceof Error ? err.message : "Failed to reload agent"}`,
      );
    });
}
