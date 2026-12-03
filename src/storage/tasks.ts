import { z } from "zod";
import { AmosError } from "../core/errors.ts";
import {
  type ConversationId,
  isId,
  type MessageId,
  newId,
  parseId,
  type TaskId,
} from "../core/ids.ts";
import { assertTransition, isTaskStatus, type TaskStatus } from "../core/task.ts";
import {
  assertStorableContent,
  type EventDetails,
  parseReason,
  parseRow,
  parseStorableLabel,
  type StoreContext,
  serializeDetails,
  timestamp,
} from "./context.ts";
import { transaction } from "./sqlite.ts";

/**
 * Tasks and their append-only event history (ADR-023, ARCHITECTURE §3, ADR-037).
 *
 * Every status change goes through `assertTransition` (src/core/task.ts), is a compare-and-set
 * update, and writes its `task_events` row in the same transaction: a status never changes without
 * its record, and a failed event insert rolls the change back.
 */

export interface TaskRecord {
  readonly id: TaskId;
  readonly conversationId: ConversationId;
  readonly status: TaskStatus;
  readonly reason: string | null;
  readonly lastCompletedStep: number | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface TaskEventRecord {
  readonly id: number;
  readonly taskId: TaskId;
  readonly at: string;
  readonly kind: "created" | "status";
  readonly fromStatus: TaskStatus | null;
  readonly toStatus: TaskStatus;
  readonly reason: string | null;
  readonly details: EventDetails | null;
}

const status = z.custom<TaskStatus>((v) => isTaskStatus(v));

const taskRow = z
  .object({
    id: z.custom<TaskId>((v) => isId("task", v)),
    conversation_id: z.custom<ConversationId>((v) => isId("conversation", v)),
    status,
    reason: z.string().nullable(),
    last_completed_step: z.number().int().nonnegative().nullable(),
    created_at: z.string(),
    updated_at: z.string(),
  })
  .transform(
    (r): TaskRecord => ({
      id: r.id,
      conversationId: r.conversation_id,
      status: r.status,
      reason: r.reason,
      lastCompletedStep: r.last_completed_step,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }),
  );

const eventRow = z
  .object({
    id: z.number().int().positive(),
    task_id: z.custom<TaskId>((v) => isId("task", v)),
    at: z.string(),
    kind: z.enum(["created", "status"]),
    from_status: status.nullable(),
    to_status: status,
    reason: z.string().nullable(),
    details: z.string().nullable(),
  })
  .transform(
    (r): TaskEventRecord => ({
      id: r.id,
      taskId: r.task_id,
      at: r.at,
      kind: r.kind,
      fromStatus: r.from_status,
      toStatus: r.to_status,
      reason: r.reason,
      details: r.details === null ? null : (JSON.parse(r.details) as EventDetails),
    }),
  );

export function getTask(ctx: StoreContext, id: TaskId): TaskRecord | undefined {
  const row = ctx.db
    .prepare(
      "SELECT id, conversation_id, status, reason, last_completed_step, created_at, updated_at FROM tasks WHERE id = ?",
    )
    .get(id);
  return row === undefined ? undefined : parseRow(taskRow, row, "task");
}

export function requireTask(ctx: StoreContext, id: TaskId): TaskRecord {
  const task = getTask(ctx, parseId("task", id));
  if (!task) throw new AmosError("STORAGE", "Task not found.", { details: { taskId: id } });
  return task;
}

export function listTasksByStatus(ctx: StoreContext, wanted: TaskStatus): TaskRecord[] {
  if (!isTaskStatus(wanted)) throw new AmosError("STORAGE", "Unknown task status.");
  return ctx.db
    .prepare(
      "SELECT id, conversation_id, status, reason, last_completed_step, created_at, updated_at FROM tasks WHERE status = ? ORDER BY created_at, id",
    )
    .all(wanted)
    .map((row) => parseRow(taskRow, row, "task"));
}

export function listTaskEvents(ctx: StoreContext, taskId: TaskId): TaskEventRecord[] {
  return ctx.db
    .prepare(
      "SELECT id, task_id, at, kind, from_status, to_status, reason, details FROM task_events WHERE task_id = ? ORDER BY id",
    )
    .all(taskId)
    .map((row) => parseRow(eventRow, row, "task event"));
}

export interface NewTaskInput {
  readonly conversationId: ConversationId;
  /** The user message that triggers the task (ADR-023), with its privacy label (ADR-028). */
  readonly userMessage: { readonly content: string; readonly label: unknown };
}

/**
 * Create a `queued` task and store its user message, in one transaction. Content is checked first
 * (size cap, known secrets, label): nothing is written if any check fails.
 */
export function createTask(
  ctx: StoreContext,
  input: NewTaskInput,
): { taskId: TaskId; messageId: MessageId } {
  const conversationId = parseId("conversation", input.conversationId);
  const content = assertStorableContent(ctx, input.userMessage.content);
  const label = parseStorableLabel(input.userMessage.label);
  const taskId = newId("task");
  const messageId = newId("message");
  const at = timestamp(ctx);
  transaction(ctx.db, () => {
    insertTask(ctx, taskId, conversationId, "queued", null, at);
    insertEvent(ctx, taskId, at, null, "queued", null, undefined);
    ctx.db
      .prepare(
        `INSERT INTO messages (id, conversation_id, task_id, seq, role, content, label, complete, created_at)
         VALUES (?, ?, ?, ?, 'user', ?, ?, 1, ?)`,
      )
      .run(messageId, conversationId, taskId, nextSeq(ctx, conversationId), content, label, at);
  });
  return { taskId, messageId };
}

/**
 * Record a task whose input was refused before anything was sent (ADR-034): it is created directly
 * as `failed` with reason `input_too_large`, and the refused content is NOT stored. Details carry
 * sizes and estimates only.
 */
export function recordRefusedTask(
  ctx: StoreContext,
  input: { readonly conversationId: ConversationId; readonly details?: EventDetails },
): TaskId {
  const conversationId = parseId("conversation", input.conversationId);
  const details = serializeDetails(ctx, input.details);
  const taskId = newId("task");
  const at = timestamp(ctx);
  transaction(ctx.db, () => {
    insertTask(ctx, taskId, conversationId, "failed", "input_too_large", at);
    insertEventRaw(ctx, taskId, at, null, "failed", "input_too_large", details);
  });
  return taskId;
}

export interface TransitionInput {
  readonly taskId: TaskId;
  readonly to: TaskStatus;
  readonly reason?: string;
  readonly details?: EventDetails;
}

/** Move a task to `to` (state machine enforced) and record the event, in one transaction. */
export function transitionTask(ctx: StoreContext, input: TransitionInput): TaskRecord {
  return transaction(ctx.db, () => applyTransition(ctx, input));
}

// ---- building blocks for other repositories (call only inside transaction()) ----

/** Transition inside an already-open transaction. */
export function applyTransition(ctx: StoreContext, input: TransitionInput): TaskRecord {
  const reason = input.reason === undefined ? null : parseReason(input.reason);
  const current = requireTask(ctx, input.taskId);
  assertTransition(current.status, input.to);
  const at = timestamp(ctx);
  const changed = ctx.db
    .prepare("UPDATE tasks SET status = ?, reason = ?, updated_at = ? WHERE id = ? AND status = ?")
    .run(input.to, reason, at, current.id, current.status).changes;
  if (changed !== 1) {
    throw new AmosError("INVALID_TASK_TRANSITION", "The task changed while it was being updated.", {
      details: { taskId: current.id, expected: current.status },
    });
  }
  insertEvent(ctx, current.id, at, current.status, input.to, reason, input.details);
  return requireTask(ctx, current.id);
}

export function nextSeq(ctx: StoreContext, conversationId: ConversationId): number {
  const row = ctx.db
    .prepare("SELECT COALESCE(MAX(seq) + 1, 0) AS next FROM messages WHERE conversation_id = ?")
    .get(conversationId) as { next: number };
  return row.next;
}

function insertTask(
  ctx: StoreContext,
  id: TaskId,
  conversationId: ConversationId,
  initial: TaskStatus,
  reason: string | null,
  at: string,
): void {
  ctx.db
    .prepare(
      "INSERT INTO tasks (id, conversation_id, status, reason, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
    )
    .run(id, conversationId, initial, reason, at, at);
}

function insertEvent(
  ctx: StoreContext,
  taskId: TaskId,
  at: string,
  from: TaskStatus | null,
  to: TaskStatus,
  reason: string | null,
  details: EventDetails | undefined,
): void {
  insertEventRaw(ctx, taskId, at, from, to, reason, serializeDetails(ctx, details));
}

function insertEventRaw(
  ctx: StoreContext,
  taskId: TaskId,
  at: string,
  from: TaskStatus | null,
  to: TaskStatus,
  reason: string | null,
  details: string | null,
): void {
  ctx.db
    .prepare(
      "INSERT INTO task_events (task_id, at, kind, from_status, to_status, reason, details) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .run(taskId, at, from === null ? "created" : "status", from, to, reason, details);
}
