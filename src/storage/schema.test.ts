/**
 * M1a phase 3b: the schema itself enforces the storage rules, independently of the repositories
 * (defence in depth). Raw SQL on purpose.
 */
import { describe, expect, it } from "vitest";
import { newId } from "../core/ids.ts";
import { migrate } from "./migrate.ts";
import { MIGRATIONS } from "./migrations.ts";
import { type Database, openDatabase } from "./sqlite.ts";

const T = "2026-12-03T10:00:00.000Z";

function fresh() {
  const db = openDatabase(":memory:");
  migrate(db, MIGRATIONS);
  const conv = newId("conversation");
  const task = newId("task");
  db.prepare("INSERT INTO conversations (id, created_at) VALUES (?, ?)").run(conv, T);
  db.prepare(
    "INSERT INTO tasks (id, conversation_id, status, created_at, updated_at) VALUES (?, ?, 'running', ?, ?)",
  ).run(task, conv, T, T);
  return { db, conv, task };
}

interface Msg {
  conversation_id: string;
  task_id: string;
  seq: number;
  role: string;
  content: string;
  label: string;
  provider_id: string | null;
  model: string | null;
  finish_reason: string | null;
  complete: number;
}

function insertMessage(db: Database, m: Msg, id: string = newId("message")) {
  return db
    .prepare(
      `INSERT INTO messages (id, conversation_id, task_id, seq, role, content, label, provider_id,
         model, finish_reason, complete, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      m.conversation_id,
      m.task_id,
      m.seq,
      m.role,
      m.content,
      m.label,
      m.provider_id,
      m.model,
      m.finish_reason,
      m.complete,
      T,
    );
}

function userMsg(conv: string, task: string, over: Partial<Msg> = {}): Msg {
  return {
    conversation_id: conv,
    task_id: task,
    seq: 0,
    role: "user",
    content: "你好",
    label: "local_only",
    provider_id: null,
    model: null,
    finish_reason: null,
    complete: 1,
    ...over,
  };
}

function assistantMsg(conv: string, task: string, over: Partial<Msg> = {}): Msg {
  return {
    ...userMsg(conv, task),
    seq: 1,
    role: "assistant",
    provider_id: "local",
    model: "qwen2.5:7b",
    finish_reason: "stop",
    ...over,
  };
}

describe("schema: ids and timestamps", () => {
  it("rejects malformed ids and wrong prefixes", () => {
    const { db } = fresh();
    const ins = db.prepare("INSERT INTO conversations (id, created_at) VALUES (?, ?)");
    expect(() => ins.run("conv_not-a-uuid", T)).toThrow(/CHECK/);
    expect(() => ins.run(newId("task"), T)).toThrow(/CHECK/);
    expect(() => ins.run(newId("conversation").toUpperCase(), T)).toThrow(/CHECK/);
    expect(() => ins.run(newId("conversation"), T)).not.toThrow();
  });

  it("accepts only UTC Date#toISOString timestamps", () => {
    const { db } = fresh();
    const ins = db.prepare("INSERT INTO conversations (id, created_at) VALUES (?, ?)");
    for (const bad of ["2026-12-03 10:00:00", "2026-12-03T18:00:00.000+08:00", "yesterday"]) {
      expect(() => ins.run(newId("conversation"), bad), bad).toThrow(/CHECK/);
    }
  });
});

describe("schema: tasks", () => {
  it("rejects unknown statuses and free-text reasons", () => {
    const { db, conv } = fresh();
    const ins = db.prepare(
      "INSERT INTO tasks (id, conversation_id, status, reason, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
    );
    expect(() => ins.run(newId("task"), conv, "paused", null, T, T)).toThrow(/CHECK/);
    expect(() => ins.run(newId("task"), conv, "failed", "The model said: rm -rf", T, T)).toThrow(
      /CHECK/,
    );
    expect(() => ins.run(newId("task"), conv, "failed", "input_too_large", T, T)).not.toThrow();
  });

  it("requires an existing conversation", () => {
    const { db } = fresh();
    expect(() =>
      db
        .prepare(
          "INSERT INTO tasks (id, conversation_id, status, created_at, updated_at) VALUES (?, ?, 'queued', ?, ?)",
        )
        .run(newId("task"), newId("conversation"), T, T),
    ).toThrow(/FOREIGN KEY/);
  });
});

describe("schema: messages", () => {
  it("stores a labelled user message and a completed assistant message", () => {
    const { db, conv, task } = fresh();
    insertMessage(db, userMsg(conv, task));
    insertMessage(db, assistantMsg(conv, task));
    expect(db.prepare("SELECT COUNT(*) AS n FROM messages").get()).toEqual({ n: 2 });
  });

  it("rejects the secret label, unknown labels and a missing label", () => {
    const { db, conv, task } = fresh();
    expect(() => insertMessage(db, userMsg(conv, task, { label: "secret" }))).toThrow(/CHECK/);
    expect(() => insertMessage(db, userMsg(conv, task, { label: "internal" }))).toThrow(/CHECK/);
    expect(() =>
      insertMessage(db, userMsg(conv, task, { label: null as unknown as string })),
    ).toThrow(/NOT NULL/);
  });

  it("caps content at 256 KiB of UTF-8, counting bytes not characters", () => {
    const { db, conv, task } = fresh();
    // 87,382 Chinese characters = 262,146 bytes: over the cap although far fewer than 262,144 chars.
    expect(() => insertMessage(db, userMsg(conv, task, { content: "字".repeat(87_382) }))).toThrow(
      /CHECK/,
    );
    expect(() =>
      insertMessage(db, userMsg(conv, task, { content: "a".repeat(262_144) })),
    ).not.toThrow();
  });

  it("allows only one user message per task", () => {
    const { db, conv, task } = fresh();
    insertMessage(db, userMsg(conv, task));
    expect(() => insertMessage(db, userMsg(conv, task, { seq: 1 }))).toThrow(/UNIQUE/);
  });

  it("keeps message order unique within a conversation", () => {
    const { db, conv, task } = fresh();
    insertMessage(db, userMsg(conv, task));
    expect(() => insertMessage(db, assistantMsg(conv, task, { seq: 0 }))).toThrow(/UNIQUE/);
  });

  it("refuses a message whose task belongs to another conversation", () => {
    const { db, task } = fresh();
    const other = newId("conversation");
    db.prepare("INSERT INTO conversations (id, created_at) VALUES (?, ?)").run(other, T);
    expect(() => insertMessage(db, userMsg(other, task))).toThrow(/FOREIGN KEY/);
  });

  it("enforces the role rules and the partial-output rules (D7)", () => {
    const { db, conv, task } = fresh();
    // A user message cannot carry provider fields or be partial.
    expect(() => insertMessage(db, userMsg(conv, task, { provider_id: "local" }))).toThrow(/CHECK/);
    expect(() => insertMessage(db, userMsg(conv, task, { complete: 0 }))).toThrow(/CHECK/);
    // An assistant message must name its provider and model.
    expect(() => insertMessage(db, assistantMsg(conv, task, { model: null }))).toThrow(/CHECK/);
    // Complete output has a normal finish reason; partial output is cancelled/error and non-empty.
    expect(() =>
      insertMessage(db, assistantMsg(conv, task, { finish_reason: "cancelled" })),
    ).toThrow(/CHECK/);
    expect(() =>
      insertMessage(db, assistantMsg(conv, task, { complete: 0, finish_reason: "stop" })),
    ).toThrow(/CHECK/);
    expect(() =>
      insertMessage(
        db,
        assistantMsg(conv, task, { complete: 0, finish_reason: "error", content: "" }),
      ),
    ).toThrow(/CHECK/);
    expect(() =>
      insertMessage(db, assistantMsg(conv, task, { complete: 0, finish_reason: "cancelled" })),
    ).not.toThrow();
  });

  it("makes messages immutable", () => {
    const { db, conv, task } = fresh();
    insertMessage(db, userMsg(conv, task));
    expect(() => db.exec("UPDATE messages SET content = 'changed'")).toThrow(/immutable/);
    expect(() => db.exec("UPDATE messages SET label = 'public'")).toThrow(/immutable/);
  });
});

describe("schema: task_events", () => {
  const ev = (
    db: Database,
    task: string,
    kind: string,
    from: string | null,
    details: string | null,
  ) =>
    db
      .prepare(
        "INSERT INTO task_events (task_id, at, kind, from_status, to_status, details) VALUES (?, ?, ?, ?, 'running', ?)",
      )
      .run(task, T, kind, from, details);

  it("is append-only: no update, no delete", () => {
    const { db, task } = fresh();
    ev(db, task, "status", "queued", null);
    expect(() => db.exec("UPDATE task_events SET to_status = 'completed'")).toThrow(/append-only/);
    expect(() => db.exec("DELETE FROM task_events")).toThrow(/append-only/);
    expect(db.prepare("SELECT COUNT(*) AS n FROM task_events").get()).toEqual({ n: 1 });
  });

  it("keeps a task with events from being deleted", () => {
    const { db, task } = fresh();
    ev(db, task, "status", "queued", null);
    expect(() => db.prepare("DELETE FROM tasks WHERE id = ?").run(task)).toThrow(/FOREIGN KEY/);
  });

  it("accepts only small, valid JSON details and consistent kinds", () => {
    const { db, task } = fresh();
    expect(() => ev(db, task, "status", "queued", "not json")).toThrow(/CHECK/);
    expect(() => ev(db, task, "status", "queued", JSON.stringify({ x: "y".repeat(5000) }))).toThrow(
      /CHECK/,
    );
    expect(() => ev(db, task, "created", "queued", null)).toThrow(/CHECK/);
    expect(() => ev(db, task, "status", null, null)).toThrow(/CHECK/);
    expect(() => ev(db, task, "status", "queued", JSON.stringify({ step: 1 }))).not.toThrow();
  });
});
