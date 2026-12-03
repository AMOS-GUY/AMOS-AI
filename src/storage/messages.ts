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
import { combineLabels, type PrivacyLabel, parsePrivacyLabel } from "../core/privacy.ts";
import { FINISH_REASONS, type FinishReason } from "../core/provider.ts";
import {
  assertStorableContent,
  contentProblem,
  type EventDetails,
  parseRow,
  type StorableLabel,
  type StoreContext,
  timestamp,
} from "./context.ts";
import { transaction } from "./sqlite.ts";
import { applyTransition, nextSeq, requireTask, type TaskRecord } from "./tasks.ts";

/**
 * Conversation messages (ADR-028 labels, D3/D4/D7/D10 rules from ADR-037).
 *
 * Labels: an assistant message is labelled with the most restrictive label of everything the
 * model was given, which is at least every earlier message in the conversation plus any extra
 * labels the caller passes (system prompt, tool results). Model output can never end up less
 * restricted than its input.
 *
 * Streaming (D7): the assistant message is written once, at the end. On cancellation or error the
 * partial text is stored with `complete = 0` only if it passes the same checks as complete output;
 * otherwise it is dropped. A crash mid-stream stores nothing, and restart recovery marks the task
 * `interrupted` (recovery.ts).
 */

export type MessageRole = "user" | "assistant";
export type PartialFinishReason = "cancelled" | "error";

export interface MessageRecord {
  readonly id: MessageId;
  readonly conversationId: ConversationId;
  readonly taskId: TaskId;
  readonly seq: number;
  readonly role: MessageRole;
  readonly content: string;
  readonly label: StorableLabel;
  readonly providerId: string | null;
  readonly model: string | null;
  readonly finishReason: FinishReason | PartialFinishReason | null;
  readonly complete: boolean;
  readonly createdAt: string;
}

const messageRow = z
  .object({
    id: z.custom<MessageId>((v) => isId("message", v)),
    conversation_id: z.custom<ConversationId>((v) => isId("conversation", v)),
    task_id: z.custom<TaskId>((v) => isId("task", v)),
    seq: z.number().int().nonnegative(),
    role: z.enum(["user", "assistant"]),
    content: z.string(),
    label: z.enum(["public", "personal", "local_only"]),
    provider_id: z.string().nullable(),
    model: z.string().nullable(),
    finish_reason: z.enum([...FINISH_REASONS, "cancelled", "error"]).nullable(),
    complete: z.union([z.literal(0), z.literal(1)]),
    created_at: z.string(),
  })
  .transform(
    (r): MessageRecord => ({
      id: r.id,
      conversationId: r.conversation_id,
      taskId: r.task_id,
      seq: r.seq,
      role: r.role,
      content: r.content,
      label: r.label,
      providerId: r.provider_id,
      model: r.model,
      finishReason: r.finish_reason,
      complete: r.complete === 1,
      createdAt: r.created_at,
    }),
  );

/** The conversation's messages in order. */
export function listMessages(ctx: StoreContext, conversationId: ConversationId): MessageRecord[] {
  return ctx.db
    .prepare(
      `SELECT id, conversation_id, task_id, seq, role, content, label, provider_id, model,
              finish_reason, complete, created_at
         FROM messages WHERE conversation_id = ? ORDER BY seq`,
    )
    .all(parseId("conversation", conversationId))
    .map((row) => parseRow(messageRow, row, "message"));
}

export interface AssistantOutput {
  readonly taskId: TaskId;
  readonly content: string;
  readonly providerId: string;
  readonly model: string;
  /** Labels of model input that is not a stored message (system prompt, tool results). */
  readonly extraInputLabels?: readonly PrivacyLabel[];
}

/**
 * Store a complete assistant message for a `running` task and advance its last completed step.
 * The task stays `running` (a later step may follow).
 */
export function recordAssistantMessage(
  ctx: StoreContext,
  output: AssistantOutput & { readonly finishReason: FinishReason },
): MessageId {
  return transaction(ctx.db, () => insertComplete(ctx, output));
}

/**
 * Store the final assistant message and move the task `running` → `completed`, atomically. This
 * is the only way a task with model output becomes `completed` here.
 */
export function completeTaskWithAnswer(
  ctx: StoreContext,
  output: AssistantOutput & { readonly finishReason: FinishReason },
): { messageId: MessageId; task: TaskRecord } {
  return transaction(ctx.db, () => {
    const messageId = insertComplete(ctx, output);
    const task = applyTransition(ctx, { taskId: output.taskId, to: "completed" });
    return { messageId, task };
  });
}

export interface StopInput {
  readonly taskId: TaskId;
  /** Cancellation and provider errors never end in `completed`. */
  readonly to: "cancelled" | "failed";
  readonly reason: string;
  readonly details?: EventDetails;
  /** Text received before the stream stopped; stored only if it is safe to store. */
  readonly partial?: AssistantOutput & { readonly finishReason: PartialFinishReason };
}

export type PartialOutcome =
  | { readonly stored: true; readonly messageId: MessageId }
  | {
      readonly stored: false;
      readonly why:
        | "none"
        | "empty"
        | "not_text"
        | "too_large"
        | "contains_secret"
        | "secret_label"
        | "task_not_running";
    };

/**
 * End a task as `cancelled` or `failed`, optionally keeping the partial output (D7). The status
 * change always happens (if the state machine allows it); the partial text is stored only when it
 * passes the same checks as complete output, and otherwise dropped without error.
 */
export function stopTask(
  ctx: StoreContext,
  input: StopInput,
): { task: TaskRecord; partial: PartialOutcome } {
  if (input.partial && input.partial.taskId !== input.taskId) {
    throw new AmosError("STORAGE", "Partial output belongs to a different task.");
  }
  return transaction(ctx.db, () => {
    const partial = maybeInsertPartial(ctx, input);
    const task = applyTransition(ctx, {
      taskId: input.taskId,
      to: input.to,
      reason: input.reason,
      ...(input.details === undefined ? {} : { details: input.details }),
    });
    return { task, partial };
  });
}

// ---- internals (run inside transaction()) ----

function insertComplete(
  ctx: StoreContext,
  output: AssistantOutput & { readonly finishReason: FinishReason },
): MessageId {
  if (!(FINISH_REASONS as readonly string[]).includes(output.finishReason)) {
    throw new AmosError("STORAGE", "Unknown finish reason for a complete message.");
  }
  const task = requireRunning(ctx, output.taskId);
  const content = assertStorableContent(ctx, output.content);
  const label = outputLabel(ctx, task, output.extraInputLabels);
  if (label === "secret") {
    throw new AmosError(
      "PRIVACY_VIOLATION",
      "Model output derived from secret data is never stored.",
    );
  }
  const id = insertAssistant(ctx, task, output, content, label, output.finishReason, 1);
  ctx.db
    .prepare(
      "UPDATE tasks SET last_completed_step = COALESCE(last_completed_step + 1, 0), updated_at = ? WHERE id = ?",
    )
    .run(timestamp(ctx), task.id);
  return id;
}

function maybeInsertPartial(ctx: StoreContext, input: StopInput): PartialOutcome {
  const partial = input.partial;
  if (!partial) return { stored: false, why: "none" };
  const task = requireTask(ctx, input.taskId);
  if (task.status !== "running") return { stored: false, why: "task_not_running" };
  const problem = contentProblem(ctx, partial.content);
  if (problem !== null) return { stored: false, why: problem };
  if (partial.content.length === 0) return { stored: false, why: "empty" };
  const label = outputLabel(ctx, task, partial.extraInputLabels);
  if (label === "secret") return { stored: false, why: "secret_label" };
  const messageId = insertAssistant(
    ctx,
    task,
    partial,
    partial.content,
    label,
    partial.finishReason,
    0,
  );
  return { stored: true, messageId };
}

function requireRunning(ctx: StoreContext, taskId: TaskId): TaskRecord {
  const task = requireTask(ctx, taskId);
  if (task.status !== "running") {
    throw new AmosError("STORAGE", "Assistant output can be stored only for a running task.", {
      details: { taskId: task.id, status: task.status },
    });
  }
  return task;
}

/** Most restrictive of the conversation's stored labels and the caller's extra input labels. */
function outputLabel(
  ctx: StoreContext,
  task: TaskRecord,
  extra: readonly PrivacyLabel[] | undefined,
): PrivacyLabel {
  const stored = ctx.db
    .prepare("SELECT DISTINCT label FROM messages WHERE conversation_id = ?")
    .all(task.conversationId)
    .map((r) => parsePrivacyLabel((r as { label: unknown }).label));
  // combineLabels throws on an empty set: output with no labelled input is refused, not guessed.
  return combineLabels([...stored, ...(extra ?? []).map(parsePrivacyLabel)]);
}

function insertAssistant(
  ctx: StoreContext,
  task: TaskRecord,
  output: AssistantOutput,
  content: string,
  label: StorableLabel,
  finishReason: FinishReason | PartialFinishReason,
  complete: 0 | 1,
): MessageId {
  const id = newId("message");
  ctx.db
    .prepare(
      `INSERT INTO messages (id, conversation_id, task_id, seq, role, content, label, provider_id,
         model, finish_reason, complete, created_at)
       VALUES (?, ?, ?, ?, 'assistant', ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      task.conversationId,
      task.id,
      nextSeq(ctx, task.conversationId),
      content,
      label,
      output.providerId,
      output.model,
      finishReason,
      complete,
      timestamp(ctx),
    );
  return id;
}
