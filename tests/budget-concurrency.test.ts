/**
 * Budget reservations under real concurrency (ADR-038, design review T1/D3): separate SQLite
 * connections and separate OS processes racing for the same day budget, a process that crashes
 * holding a reservation, and a live process whose request recovery must leave alone.
 */
import { type ChildProcess, spawn } from "node:child_process";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Redactor } from "../src/logging/redact.ts";
import { createConversation } from "../src/storage/conversations.ts";
import { migrate } from "../src/storage/migrate.ts";
import { MIGRATIONS } from "../src/storage/migrations.ts";
import { reserveCloudRequest } from "../src/storage/model-requests.ts";
import { recoverAfterRestart } from "../src/storage/recovery.ts";
import { openDatabase } from "../src/storage/sqlite.ts";
import { createTask, getTask, transitionTask } from "../src/storage/tasks.ts";
import { tempDir } from "./helpers.ts";

const NOW = "2026-12-04T10:00:00.000Z";
const WORKER = path.join(import.meta.dirname, "fixtures", "budget-worker.ts");

/** Open connections, closed before the temp directory is removed (Windows refuses otherwise). */
const open: { close(): void }[] = [];
afterEach(() => {
  for (const db of open.splice(0)) db.close();
});

function database() {
  const file = path.join(tempDir(), "amos.db");
  const db = openDatabase(file);
  open.push(db);
  migrate(db, MIGRATIONS);
  const ctx = { db, secrets: new Redactor(), now: () => new Date(NOW) };
  const task = () => {
    const conversationId = createConversation(ctx);
    const { taskId } = createTask(ctx, {
      conversationId,
      userMessage: { content: "x", label: "public" },
    });
    transitionTask(ctx, { taskId, to: "running" });
    return taskId;
  };
  return { file, ctx, task };
}

const reserveArgs = (taskId: string) => ({
  taskId: taskId as never,
  providerId: "deepseek",
  model: "deepseek-chat",
  estimatedInputTokens: 5_000,
  conservativeInputTokens: 6_000,
  maxOutputTokens: 1_500,
  price: {
    providerId: "deepseek",
    model: "deepseek-chat",
    inputMicroUsdPerMTok: 500_000,
    outputMicroUsdPerMTok: 2_000_000,
    effectiveFrom: "2026-11-01",
  },
  limits: { task: 50_000, day: 100_000, month: 2_000_000 },
});

interface Worker {
  readonly child: ChildProcess;
  /** Resolves with the first JSON line the worker prints. */
  readonly line: Promise<Record<string, unknown>>;
  readonly exit: Promise<number | null>;
}

function worker(args: object): Worker {
  const child = spawn(process.execPath, [WORKER, JSON.stringify(args)], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  let err = "";
  child.stderr?.on("data", (c) => {
    err += c;
  });
  const exit = new Promise<number | null>((resolve) => child.on("exit", resolve));
  const line = new Promise<Record<string, unknown>>((resolve, reject) => {
    child.stdout?.on("data", (c) => {
      out += c;
      const nl = out.indexOf("\n");
      if (nl >= 0) resolve(JSON.parse(out.slice(0, nl)) as Record<string, unknown>);
    });
    void exit.then((code) => reject(new Error(`worker exited ${code} without output: ${err}`)));
  });
  return { child, line, exit };
}

const reservedTotal = (ctx: ReturnType<typeof database>["ctx"]) =>
  (
    ctx.db
      .prepare(
        "SELECT COALESCE(SUM(amount_uusd), 0) AS s FROM budget_ledger WHERE kind = 'reserve'",
      )
      .get() as { s: number }
  ).s;

describe("budget concurrency", () => {
  it("a second connection waiting on the write lock fails closed, reserving nothing", () => {
    const { file, ctx, task } = database();
    const taskId = task();
    const other = openDatabase(file);
    open.push(other);
    other.exec("PRAGMA busy_timeout = 100");
    ctx.db.exec("BEGIN IMMEDIATE");
    try {
      expect(() => reserveCloudRequest({ ...ctx, db: other }, reserveArgs(taskId))).toThrow(
        /locked|busy/i,
      );
    } finally {
      ctx.db.exec("ROLLBACK");
    }
    expect(reservedTotal(ctx)).toBe(0);
    expect(reserveCloudRequest({ ...ctx, db: other }, reserveArgs(taskId)).ok).toBe(true);
  });

  it("separate processes racing for one day budget never exceed it", async () => {
    const { file, ctx, task } = database();
    const tasks = Array.from({ length: 30 }, task);
    const startAt = Date.now() + 1_500;
    const workers = Array.from({ length: 6 }, (_, i) =>
      worker({ mode: "race", db: file, now: NOW, startAt, tasks: tasks.slice(i * 5, i * 5 + 5) }),
    );
    const results = await Promise.all(workers.map((w) => w.line));
    await Promise.all(workers.map((w) => w.exit));
    const admitted = results.reduce((n, r) => n + Number(r["ok"]), 0);
    expect(admitted).toBe(16); // ⌊100,000 / 6,000⌋
    expect(reservedTotal(ctx)).toBe(96_000);
    const failed = tasks.filter((t) => getTask(ctx, t)?.status === "failed");
    expect(failed).toHaveLength(14);
  }, 60_000);

  it("a process that crashes holding a reservation: recovery books it unverified, fully charged", async () => {
    const { file, ctx, task } = database();
    const taskId = task();
    const w = worker({ mode: "crash", db: file, now: NOW, tasks: [taskId] });
    const { requestId } = await w.line;
    expect(await w.exit).toBe(3);
    const result = recoverAfterRestart(ctx);
    expect(result.interruptedRequests).toEqual([requestId]);
    expect(result.interruptedTasks).toEqual([taskId]);
    expect(reservedTotal(ctx)).toBe(6_000);
    expect(
      ctx.db.prepare("SELECT kind, basis, amount_uusd FROM budget_ledger ORDER BY id").all(),
    ).toEqual([
      { kind: "reserve", basis: null, amount_uusd: 6_000 },
      { kind: "settle", basis: "unverified", amount_uusd: 0 },
    ]);
  }, 60_000);

  it("never interrupts the request of another live process (D3)", async () => {
    const { file, ctx, task } = database();
    const taskId = task();
    const w = worker({ mode: "hold", db: file, now: NOW, tasks: [taskId] });
    try {
      const { requestId } = await w.line;
      const result = recoverAfterRestart(ctx);
      expect(result.liveRequests).toEqual([requestId]);
      expect(result.interruptedRequests).toEqual([]);
      expect(getTask(ctx, taskId)?.status).toBe("running");
    } finally {
      w.child.kill();
      await w.exit;
    }
    // Once that process is gone, its request is an orphan.
    expect(recoverAfterRestart(ctx).interruptedTasks).toEqual([taskId]);
  }, 60_000);
});
