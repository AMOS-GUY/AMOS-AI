import type { TaskId } from "../core/ids.ts";
import { assessRecovery, type RecoveryAssessment, statusAfterRestart } from "../core/task.ts";
import type { StoreContext } from "./context.ts";
import { transaction } from "./sqlite.ts";
import { applyTransition, listTasksByStatus, requireTask } from "./tasks.ts";

/**
 * Restart recovery (ARCHITECTURE §3, M1a phase 3d).
 *
 * At startup, before any new work, every task still `running` was cut off by a crash or stop: it
 * becomes `interrupted` (reason `restart`), never silently resumed. Tasks waiting for approval keep
 * waiting; queued tasks stay queued. All changes happen in one transaction, each with its event.
 */
export function markRunningInterrupted(ctx: StoreContext): TaskId[] {
  return transaction(ctx.db, () =>
    listTasksByStatus(ctx, "running").map((task) => {
      const to = statusAfterRestart(task.status);
      applyTransition(ctx, { taskId: task.id, to, reason: "restart" });
      return task.id;
    }),
  );
}

/**
 * Whether an interrupted task may be re-queued without asking the owner (src/core/task.ts).
 * M1 has no effectful tools, so no tool call can be in flight; M2 must supply that fact from its
 * tool-call records before effectful tools exist.
 */
export function assessTaskRecovery(ctx: StoreContext, taskId: TaskId): RecoveryAssessment {
  const task = requireTask(ctx, taskId);
  return assessRecovery(task.status, {
    toolCallInFlight: false,
    lastCompletedStep: task.lastCompletedStep,
  });
}
