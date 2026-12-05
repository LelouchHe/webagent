import {
  beginConnectionEpoch,
  clearCancelTimer,
  setBusy,
  state,
} from "./state.ts";
import { discardAssistantPreview, discardThinkingPreview } from "./render.ts";
import { beginTaskTopologyGeneration } from "./task-topology.ts";
import { discardInFlightReplays, previewReconciler } from "./events.ts";

export function cleanupConnectionRecoveryState(): void {
  beginConnectionEpoch();
  beginTaskTopologyGeneration();
  discardInFlightReplays();
  previewReconciler.clearActive();
  discardThinkingPreview();
  discardAssistantPreview();
  if (state.currentBashEl) {
    state.currentBashEl.dataset.bashDisconnected = "1";
  }
  state.pendingToolCallIds.clear();
  state.pendingPermissionRequestIds.clear();
  state.pendingPromptDone = false;
  state.turnEnded = false;
  state.currentPromptId = null;
  state.lastStateSeq = 0;
  clearCancelTimer();
  setBusy(false);
}
