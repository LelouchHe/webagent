import * as api from "./api.ts";
import {
  beginReloadFeedback,
  cancelReloadFeedback,
  finishReloadFeedbackFromHttp,
} from "./reload-feedback.ts";
import { addSystem } from "./render.ts";
import { state } from "./state.ts";

export function reloadCurrentAgent(): void {
  addSystem("Reloading agent…");
  const taskId = state.taskId ?? undefined;
  const feedback = beginReloadFeedback(state.taskId);
  api
    .reloadAgent(taskId)
    .then(() => {
      finishReloadFeedbackFromHttp(feedback);
    })
    .catch((err) => {
      if (cancelReloadFeedback(feedback)) {
        addSystem(
          `err: ${err instanceof Error ? err.message : "Failed to reload agent"}`,
        );
      }
    });
}
