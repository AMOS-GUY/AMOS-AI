import type { RequestId, TaskId } from "../core/ids.ts";
import { assessRecovery, type RecoveryAssessment, statusAfterRestart } from "../core/task.ts";
import type { StoreContext } from "./context.ts";
import {
  interruptOrphanedRequest,
  listInFlightRequests,
  PROCESS_OWNER,
  type RequestOwner,
} from "./model-requests.ts";
import { transaction } from "./sqlite.ts";
import { applyTransition, listTasksByStatus, requireTask } from "./tasks.ts";

/**
 * Restart recovery (ARCHITECTURE §3, M1a phases 3d and 4; ADR-038 D3/D4).
 *
 * One top-level transaction (transactions never nest) does all of it:
 *  1. In-flight model requests whose owning process is gone become `interrupted`. A cloud request
 *     keeps its full reservation, booked as an unverified settlement: an unknown outcome is never
 *     released (ADR-029).
 *  2. Tasks still `running` become `interrupted` (reason `restart`), never silently resumed —
 *     except a task with an in-flight request that a live process still owns.
 *
 * Ownership (D3): every request row records the store session and process id that started it.
 * Recovery never touches a request of the current session, nor one whose process is still alive.
 * Liveness is checked with `process.kill(pid, 0)`; if a dead owner's pid was reused, the request
 * is wrongly considered live and simply stays reserved (charged) until a later recovery — the safe
 * direction. Task rows carry no owner, so step 2 still assumes this is the only AMOS process
 * working on the database: recovery is a primitive, **not wired to any startup path**, until the
 * daemon's single-instance lock exists (phase 8, ADR-030).
 */

export interface RecoveryOptions {
  /** This process's identity; its own requests are never touched. */
  readonly owner?: RequestOwner;
  /** Whether a process id is alive. Defaults to `process.kill(pid, 0)`. */
  readonly isProcessAlive?: (pid: number) => boolean;
}

export interface RecoveryResult {
  readonly interruptedTasks: TaskId[];
  readonly interruptedRequests: RequestId[];
  /** In-flight requests left alone because their owner is this session or still alive. */
  readonly liveRequests: RequestId[];
}

/** Whether `pid` names a running process. Errs towards "alive" (keeps money reserved). */
export function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // ESRCH: no such process. EPERM: it exists but belongs to someone else. Anything else: assume
    // alive, so recovery never interrupts work it cannot prove is dead.
    return (error as { code?: string }).code !== "ESRCH";
  }
}

export function recoverAfterRestart(
  ctx: StoreContext,
  options: RecoveryOptions = {},
): RecoveryResult {
  const owner = options.owner ?? PROCESS_OWNER;
  const isAlive = options.isProcessAlive ?? processIsAlive;
  return transaction(ctx.db, () => {
    const interruptedRequests: RequestId[] = [];
    const liveRequests: RequestId[] = [];
    const tasksWithLiveRequests = new Set<TaskId>();
    for (const request of listInFlightRequests(ctx)) {
      if (request.ownerSession === owner.sessionId || isAlive(request.ownerPid)) {
        liveRequests.push(request.id);
        tasksWithLiveRequests.add(request.taskId);
        continue;
      }
      interruptOrphanedRequest(ctx, request);
      interruptedRequests.push(request.id);
    }
    const interruptedTasks = listTasksByStatus(ctx, "running")
      .filter((task) => !tasksWithLiveRequests.has(task.id))
      .map((task) => {
        applyTransition(ctx, {
          taskId: task.id,
          to: statusAfterRestart(task.status),
          reason: "restart",
        });
        return task.id;
      });
    return { interruptedTasks, interruptedRequests, liveRequests };
  });
}

/**
 * Phase 3 entry point, kept for compatibility: the same atomic recovery, returning the tasks it
 * interrupted. Requests and tasks are recovered together (ADR-038 D4).
 */
export function markRunningInterrupted(ctx: StoreContext, options: RecoveryOptions = {}): TaskId[] {
  return recoverAfterRestart(ctx, options).interruptedTasks;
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
