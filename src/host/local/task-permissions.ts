import type {
  PermissionResponseBodyReadResult,
  PublicPendingPermission,
  RespondPermissionResult,
  TaskPermissionService,
} from "../../api/index.ts";
import type { PushService } from "../../push-service.ts";
import type { Store } from "../../store/index.ts";
import type { TaskManager } from "../../task/index.ts";

export interface TaskPermissionServiceDeps {
  store: Store;
  tasks?: TaskManager;
  pushService?: Pick<PushService, "sendClose">;
}

function extractPermissionDecision(
  parsed: PermissionResponseBodyReadResult,
):
  | { ok: true; optionId?: string; denied?: boolean }
  | { ok: false; message: string } {
  if (parsed.kind === "invalid_json") {
    return { ok: false, message: "Invalid JSON" };
  }
  if (parsed.kind === "invalid_input") {
    return { ok: false, message: parsed.message };
  }
  if (!parsed.optionId && !parsed.denied) {
    return { ok: false, message: "Provide optionId or denied:true" };
  }
  return { ok: true, optionId: parsed.optionId, denied: parsed.denied };
}

export function createTaskPermissionService(
  deps: TaskPermissionServiceDeps,
): TaskPermissionService {
  const { store, tasks, pushService } = deps;

  return {
    listPermissions(taskId: string): PublicPendingPermission[] {
      return tasks?.getPendingPermissions(taskId) ?? [];
    },

    async respondPermission(
      taskId: string,
      requestId: string,
      readInput: () => Promise<PermissionResponseBodyReadResult>,
    ): Promise<RespondPermissionResult> {
      const perm = tasks?.pendingPermissions.get(requestId);
      if (!perm) return { kind: "not_found" };
      if (perm.taskId !== taskId) return { kind: "task_mismatch" };
      const pendingTransport = tasks?.permissionTransport(perm) ?? null;
      if (!pendingTransport) return { kind: "agent_not_ready" };

      const decision = extractPermissionDecision(await readInput());
      if (!decision.ok) {
        return { kind: "invalid_input", message: decision.message };
      }

      // Re-verify identity, lease, and transport availability synchronously
      // after the body await before committing the decision.
      const stillPending = tasks!.pendingPermissions.get(requestId);
      if (
        stillPending !== perm ||
        !tasks!.acceptsPendingPermission(perm) ||
        !(pendingTransport.isAvailable?.() ?? true)
      ) {
        return { kind: "execution_replaced" };
      }

      const denied = Boolean(decision.denied);
      const optionId = decision.optionId ?? "deny";
      const optionName =
        perm.options.find((o) => o.optionId === optionId)?.label ?? optionId;

      if (denied) {
        pendingTransport.denyPermission(requestId);
      } else {
        pendingTransport.resolvePermission(requestId, optionId);
      }

      tasks!.pendingPermissions.delete(requestId);
      tasks!.syncPendingPermissions(taskId);

      const permEventData = { requestId, optionName, denied };
      store.saveEvent(
        perm.taskId,
        "permission_response",
        { ...permEventData, optionId },
        { from_ref: "user" },
      );

      if (pushService) {
        void pushService.sendClose(`sess-${perm.taskId}-perm-${requestId}`);
      }

      return { kind: "ok" };
    },
  };
}
