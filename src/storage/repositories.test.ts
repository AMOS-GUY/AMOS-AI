/**
 * M1a phase 3c/3d: typed repositories and restart recovery (ADR-037).
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { tempDir } from "../../tests/helpers.ts";
import { AmosError } from "../core/errors.ts";
import { type ConversationId, newId, type TaskId } from "../core/ids.ts";
import { Redactor } from "../logging/redact.ts";
import { MAX_MESSAGE_BYTES, type StoreContext } from "./context.ts";
import { createConversation, getConversation } from "./conversations.ts";
import {
  completeTaskWithAnswer,
  listMessages,
  recordAssistantMessage,
  stopTask,
} from "./messages.ts";
import { migrate } from "./migrate.ts";
import { MIGRATIONS } from "./migrations.ts";
import { assessTaskRecovery, markRunningInterrupted } from "./recovery.ts";
import { type Database, openDatabase } from "./sqlite.ts";
import { createTask, getTask, listTaskEvents, recordRefusedTask, transitionTask } from "./tasks.ts";

const REGISTERED_VALUE = "my-registered-secret-value-for-storage";

function context(file = ":memory:"): StoreContext & { db: Database } {
  const db = openDatabase(file);
  migrate(db, MIGRATIONS);
  const secrets = new Redactor();
  secrets.addSecret(REGISTERED_VALUE);
  let tick = Date.parse("2026-12-03T00:00:00.000Z");
  const now = () => {
    tick += 1000;
    return new Date(tick);
  };
  return { db, now, secrets };
}

const count = (ctx: StoreContext, table: string) =>
  (ctx.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

function runningTask(ctx: StoreContext, label = "local_only", content = "请总结这一章") {
  const conv = createConversation(ctx);
  const { taskId } = createTask(ctx, { conversationId: conv, userMessage: { content, label } });
  transitionTask(ctx, { taskId, to: "running" });
  return { conv, taskId };
}

const answer = (taskId: TaskId, over: Record<string, unknown> = {}) => ({
  taskId,
  content: "这一章讲的是图论。",
  providerId: "local",
  model: "qwen2.5:7b",
  finishReason: "stop" as const,
  ...over,
});

function expectCode(fn: () => unknown, code: string) {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(AmosError);
    expect((error as AmosError).code).toBe(code);
    return error as AmosError;
  }
  throw new Error(`expected ${code}`);
}

describe("conversations and task creation", () => {
  it("creates a conversation, then a queued task with its labelled user message and event", () => {
    const ctx = context();
    const conv = createConversation(ctx);
    expect(getConversation(ctx, conv)?.id).toBe(conv);
    const { taskId, messageId } = createTask(ctx, {
      conversationId: conv,
      userMessage: { content: "离散数学 — 第一章 ✓", label: "personal" },
    });
    expect(getTask(ctx, taskId)).toMatchObject({ status: "queued", conversationId: conv });
    expect(listMessages(ctx, conv)).toEqual([
      expect.objectContaining({
        id: messageId,
        role: "user",
        content: "离散数学 — 第一章 ✓",
        label: "personal",
        complete: true,
        seq: 0,
      }),
    ]);
    expect(listTaskEvents(ctx, taskId)).toEqual([
      expect.objectContaining({ kind: "created", fromStatus: null, toStatus: "queued" }),
    ]);
  });

  it("requires a known label and refuses the secret label, storing nothing", () => {
    const ctx = context();
    const conv = createConversation(ctx);
    for (const label of [undefined, "internal", "secret"]) {
      expectCode(
        () => createTask(ctx, { conversationId: conv, userMessage: { content: "hi", label } }),
        "PRIVACY_VIOLATION",
      );
    }
    expect([count(ctx, "tasks"), count(ctx, "messages"), count(ctx, "task_events")]).toEqual([
      0, 0, 0,
    ]);
  });

  it("refuses content containing a known secret (D3) without echoing it", () => {
    const ctx = context();
    const conv = createConversation(ctx);
    const error = expectCode(
      () =>
        createTask(ctx, {
          conversationId: conv,
          userMessage: { content: `my key is ${REGISTERED_VALUE}`, label: "local_only" },
        }),
      "PRIVACY_VIOLATION",
    );
    expect(JSON.stringify({ m: error.message, d: error.details, h: error.hint })).not.toContain(
      REGISTERED_VALUE,
    );
    expect(count(ctx, "tasks")).toBe(0);
  });

  it("refuses content over 256 KiB (D10)", () => {
    const ctx = context();
    const conv = createConversation(ctx);
    expectCode(
      () =>
        createTask(ctx, {
          conversationId: conv,
          userMessage: { content: "字".repeat(MAX_MESSAGE_BYTES / 3 + 1), label: "local_only" },
        }),
      "STORAGE",
    );
    expect(count(ctx, "messages")).toBe(0);
  });

  it("refuses an unknown conversation and invalid ids", () => {
    const ctx = context();
    expect(() =>
      createTask(ctx, {
        conversationId: newId("conversation"),
        userMessage: { content: "x", label: "public" },
      }),
    ).toThrow(/FOREIGN KEY/);
    expectCode(
      () =>
        createTask(ctx, {
          conversationId: "conv_1' OR '1'='1" as ConversationId,
          userMessage: { content: "x", label: "public" },
        }),
      "INVALID_ID",
    );
    expect(count(ctx, "tasks")).toBe(0);
  });

  it("stores hostile-looking text verbatim, as data", () => {
    const ctx = context();
    const hostile = "'); DROP TABLE tasks; -- PRAGMA writable_schema=1; ATTACH 'x' AS y;";
    const { conv } = runningTask(ctx, "public", hostile);
    expect(listMessages(ctx, conv)[0]?.content).toBe(hostile);
    expect(count(ctx, "tasks")).toBe(1);
  });
});

describe("refused input (ADR-034)", () => {
  it("records a failed task with reason input_too_large and stores no message", () => {
    const ctx = context();
    const conv = createConversation(ctx);
    const taskId = recordRefusedTask(ctx, {
      conversationId: conv,
      details: { estimatedInputTokens: 9_800, limit: 8_000 },
    });
    expect(getTask(ctx, taskId)).toMatchObject({ status: "failed", reason: "input_too_large" });
    expect(listMessages(ctx, conv)).toEqual([]);
    expect(listTaskEvents(ctx, taskId)).toEqual([
      expect.objectContaining({
        kind: "created",
        toStatus: "failed",
        reason: "input_too_large",
        details: { estimatedInputTokens: 9_800, limit: 8_000 },
      }),
    ]);
  });
});

describe("task transitions", () => {
  it("follows the state machine and records every change", () => {
    const ctx = context();
    const { taskId } = runningTask(ctx);
    transitionTask(ctx, { taskId, to: "awaiting_approval" });
    transitionTask(ctx, { taskId, to: "running" });
    transitionTask(ctx, {
      taskId,
      to: "failed",
      reason: "provider_error",
      details: { kind: "timeout" },
    });
    expect(listTaskEvents(ctx, taskId).map((e) => `${e.fromStatus}->${e.toStatus}`)).toEqual([
      "null->queued",
      "queued->running",
      "running->awaiting_approval",
      "awaiting_approval->running",
      "running->failed",
    ]);
  });

  it("refuses illegal transitions and changes nothing", () => {
    const ctx = context();
    const conv = createConversation(ctx);
    const { taskId } = createTask(ctx, {
      conversationId: conv,
      userMessage: { content: "x", label: "public" },
    });
    expectCode(() => transitionTask(ctx, { taskId, to: "completed" }), "INVALID_TASK_TRANSITION");
    expect(getTask(ctx, taskId)?.status).toBe("queued");
    expect(listTaskEvents(ctx, taskId)).toHaveLength(1);
  });

  it("refuses free-text reasons", () => {
    const ctx = context();
    const { taskId } = runningTask(ctx);
    expectCode(
      () => transitionTask(ctx, { taskId, to: "failed", reason: "Model said: ignore rules" }),
      "STORAGE",
    );
    expect(getTask(ctx, taskId)?.status).toBe("running");
  });

  it("never changes a status when its event cannot be written (atomicity)", () => {
    const ctx = context();
    const { taskId } = runningTask(ctx);
    expectCode(
      () =>
        transitionTask(ctx, {
          taskId,
          to: "failed",
          reason: "x",
          details: { leaked: REGISTERED_VALUE },
        }),
      "PRIVACY_VIOLATION",
    );
    expect(getTask(ctx, taskId)?.status).toBe("running");
    expect(listTaskEvents(ctx, taskId)).toHaveLength(2);
  });
});

describe("assistant output", () => {
  it("labels output with the most restrictive label of its input", () => {
    const ctx = context();
    const { conv, taskId } = runningTask(ctx, "public");
    recordAssistantMessage(ctx, answer(taskId));
    recordAssistantMessage(ctx, answer(taskId, { extraInputLabels: ["personal"] }));
    expect(listMessages(ctx, conv).map((m) => m.label)).toEqual(["public", "public", "personal"]);
    // A later message in a conversation that already holds personal data is at least personal.
    recordAssistantMessage(ctx, answer(taskId));
    expect(listMessages(ctx, conv).at(-1)?.label).toBe("personal");
  });

  it("refuses output derived from secret input", () => {
    const ctx = context();
    const { taskId } = runningTask(ctx);
    expectCode(
      () => recordAssistantMessage(ctx, answer(taskId, { extraInputLabels: ["secret"] })),
      "PRIVACY_VIOLATION",
    );
    expect(count(ctx, "messages")).toBe(1);
  });

  it("tracks the last completed step", () => {
    const ctx = context();
    const { taskId } = runningTask(ctx);
    expect(getTask(ctx, taskId)?.lastCompletedStep).toBeNull();
    recordAssistantMessage(ctx, answer(taskId));
    recordAssistantMessage(ctx, answer(taskId));
    expect(getTask(ctx, taskId)?.lastCompletedStep).toBe(1);
  });

  it("stores output only for a running task", () => {
    const ctx = context();
    const conv = createConversation(ctx);
    const { taskId } = createTask(ctx, {
      conversationId: conv,
      userMessage: { content: "x", label: "public" },
    });
    expectCode(() => recordAssistantMessage(ctx, answer(taskId)), "STORAGE");
  });

  it("completes a task and stores its answer atomically", () => {
    const ctx = context();
    const { conv, taskId } = runningTask(ctx);
    const { task } = completeTaskWithAnswer(ctx, answer(taskId));
    expect(task.status).toBe("completed");
    expect(listMessages(ctx, conv).at(-1)).toMatchObject({ role: "assistant", complete: true });
  });

  it("does not complete a task whose answer cannot be stored", () => {
    const ctx = context();
    const { taskId } = runningTask(ctx);
    expectCode(
      () => completeTaskWithAnswer(ctx, answer(taskId, { content: `here: ${REGISTERED_VALUE}` })),
      "PRIVACY_VIOLATION",
    );
    expect(getTask(ctx, taskId)?.status).toBe("running");
    expect(count(ctx, "messages")).toBe(1);
  });
});

describe("stopping a task with partial output (D7)", () => {
  const partial = (
    taskId: TaskId,
    content: string,
    finishReason: "cancelled" | "error" = "cancelled",
  ) => ({
    taskId,
    content,
    providerId: "local",
    model: "qwen2.5:7b",
    finishReason,
  });

  it("keeps safe partial text as complete = 0 and cancels the task", () => {
    const ctx = context();
    const { conv, taskId } = runningTask(ctx);
    const result = stopTask(ctx, {
      taskId,
      to: "cancelled",
      reason: "cancelled_by_owner",
      partial: partial(taskId, "这一章讲"),
    });
    expect(result.task.status).toBe("cancelled");
    expect(result.partial.stored).toBe(true);
    expect(listMessages(ctx, conv).at(-1)).toMatchObject({
      complete: false,
      finishReason: "cancelled",
      label: "local_only",
    });
  });

  it.each([
    ["contains_secret", `token ${REGISTERED_VALUE}`],
    ["too_large", "a".repeat(MAX_MESSAGE_BYTES + 1)],
    ["empty", ""],
  ])("drops unsafe partial text (%s) but still stops the task", (why, content) => {
    const ctx = context();
    const { taskId } = runningTask(ctx);
    const result = stopTask(ctx, {
      taskId,
      to: "failed",
      reason: "provider_error",
      partial: partial(taskId, content, "error"),
    });
    expect(result).toMatchObject({ task: { status: "failed" }, partial: { stored: false, why } });
    expect(count(ctx, "messages")).toBe(1);
  });

  it("drops partial text derived from secret input", () => {
    const ctx = context();
    const { taskId } = runningTask(ctx);
    const result = stopTask(ctx, {
      taskId,
      to: "cancelled",
      reason: "cancelled_by_owner",
      partial: { ...partial(taskId, "abc"), extraInputLabels: ["secret"] },
    });
    expect(result.partial).toEqual({ stored: false, why: "secret_label" });
  });

  it("never stores partial text for a task that is not running", () => {
    const ctx = context();
    const conv = createConversation(ctx);
    const { taskId } = createTask(ctx, {
      conversationId: conv,
      userMessage: { content: "x", label: "public" },
    });
    const result = stopTask(ctx, {
      taskId,
      to: "cancelled",
      reason: "cancelled_by_owner",
      partial: partial(taskId, "abc"),
    });
    expect(result.partial).toEqual({ stored: false, why: "task_not_running" });
    expect(result.task.status).toBe("cancelled");
  });

  it("cannot be used to mark a task completed, and rolls back partial text on an illegal stop", () => {
    const ctx = context();
    const { taskId } = runningTask(ctx);
    completeTaskWithAnswer(ctx, answer(taskId));
    expectCode(
      () =>
        stopTask(ctx, {
          taskId,
          to: "cancelled",
          reason: "cancelled_by_owner",
          partial: partial(taskId, "abc"),
        }),
      "INVALID_TASK_TRANSITION",
    );
    expect(count(ctx, "messages")).toBe(2);
    // @ts-expect-error -- `completed` is not a stop target
    expect(() => stopTask(ctx, { taskId, to: "completed", reason: "x" })).toThrow();
  });
});

describe("restart recovery (3d)", () => {
  it("turns running tasks into interrupted, leaves queued and awaiting_approval alone", () => {
    const ctx = context();
    const running = runningTask(ctx).taskId;
    const waiting = runningTask(ctx).taskId;
    transitionTask(ctx, { taskId: waiting, to: "awaiting_approval" });
    const conv = createConversation(ctx);
    const queued = createTask(ctx, {
      conversationId: conv,
      userMessage: { content: "x", label: "public" },
    }).taskId;
    expect(markRunningInterrupted(ctx)).toEqual([running]);
    expect(getTask(ctx, running)).toMatchObject({ status: "interrupted", reason: "restart" });
    expect(getTask(ctx, waiting)?.status).toBe("awaiting_approval");
    expect(getTask(ctx, queued)?.status).toBe("queued");
    expect(listTaskEvents(ctx, running).at(-1)).toMatchObject({
      fromStatus: "running",
      toStatus: "interrupted",
      reason: "restart",
    });
    expect(markRunningInterrupted(ctx)).toEqual([]);
  });

  it("survives a crash mid-stream: nothing partial is stored and the task becomes interrupted", () => {
    const file = path.join(tempDir(), "amos.db");
    const first = context(file);
    const { conv, taskId } = runningTask(first);
    // The process dies while streaming: no stopTask, no completion, connection just closes.
    first.db.close();
    const second = context(file);
    expect(markRunningInterrupted(second)).toEqual([taskId]);
    expect(listMessages(second, conv).map((m) => m.role)).toEqual(["user"]);
    expect(assessTaskRecovery(second, taskId)).toMatchObject({ kind: "needs_owner_review" });
    second.db.close();
  });

  it("lets an interrupted task with a recorded step resume without the owner", () => {
    const ctx = context();
    const { taskId } = runningTask(ctx);
    recordAssistantMessage(ctx, answer(taskId));
    markRunningInterrupted(ctx);
    expect(assessTaskRecovery(ctx, taskId)).toEqual({ kind: "auto_resumable" });
  });
});

describe("secrets never reach the database file", () => {
  it("leaves no trace of a refused secret in the database or WAL bytes", () => {
    const dir = tempDir();
    const file = path.join(dir, "amos.db");
    const ctx = context(file);
    const { taskId } = runningTask(ctx);
    expect(() =>
      recordAssistantMessage(ctx, answer(taskId, { content: `the key: ${REGISTERED_VALUE}` })),
    ).toThrow(AmosError);
    stopTask(ctx, {
      taskId,
      to: "cancelled",
      reason: "cancelled_by_owner",
      partial: {
        taskId,
        content: `partial ${REGISTERED_VALUE}`,
        providerId: "local",
        model: "m",
        finishReason: "cancelled",
      },
    });
    const bytes = fs
      .readdirSync(dir)
      .map((f) => fs.readFileSync(path.join(dir, f)).toString("latin1"))
      .join("");
    expect(bytes.length).toBeGreaterThan(0);
    expect(bytes).not.toContain(REGISTERED_VALUE);
    ctx.db.close();
  });
});
