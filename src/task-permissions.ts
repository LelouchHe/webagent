import type {
  PermissionResponseBodyReadResult,
  PublicPendingPermission,
  RespondPermissionResult,
  TaskPermissionService,
} from "./api/task-http.ts";
import type { PushService } from "./push-service.ts";
import type { Store } from "./store/index.ts";
import type { TaskManager } from "./task/index.ts";

export interface TaskPermissionServiceDeps {
  store: Store;
  tasks?: TaskManager;
  pushService?: Pick<PushService, "sendClose">;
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

      const parsed = await readInput();
      if (parsed.kind === "invalid_json") {
        return { kind: "invalid_input", message: "Invalid JSON" };
      }
      if (!parsed.optionId && !parsed.denied) {
        return {
          kind: "invalid_input",
          message: "Provide optionId or denied:true",
        };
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

      const denied = Boolean(parsed.denied);
      const optionId = parsed.optionId ?? "deny";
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
