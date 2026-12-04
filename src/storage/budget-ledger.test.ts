/**
 * M1a phase 4c/4d/4f: migration 3, the model-request repository, the budget ledger and restart
 * recovery (ADR-029, ADR-033, ADR-035, ADR-038).
 */
import { describe, expect, it } from "vitest";
import type { Price } from "../budget/pricing.ts";
import type { TaskId } from "../core/ids.ts";
import { Redactor } from "../logging/redact.ts";
import type { StoreContext } from "./context.ts";
import { createConversation } from "./conversations.ts";
import { migrate } from "./migrate.ts";
import { MIGRATIONS } from "./migrations.ts";
import {
  type BudgetLimits,
  CLOCK_TOLERANCE_MS,
  committedSpend,
  PROCESS_OWNER,
  type RequestOwner,
  recordLocalRequest,
  reserveCloudRequest,
  settleRequest,
} from "./model-requests.ts";
import { markRunningInterrupted, processIsAlive, recoverAfterRestart } from "./recovery.ts";
import { type Database, openDatabase } from "./sqlite.ts";
import { createTask, getTask, listTaskEvents, transitionTask } from "./tasks.ts";

const LIMITS: BudgetLimits = { task: 50_000, day: 100_000, month: 2_000_000 };
const PRICE: Price = {
  providerId: "deepseek",
  model: "deepseek-chat",
  inputMicroUsdPerMTok: 500_000,
  outputMicroUsdPerMTok: 2_000_000,
  effectiveFrom: "2026-11-01",
};
/** Conservative input that reserves exactly 6,000 µUSD at PRICE (the design review example). */
const TOKENS = {
  estimatedInputTokens: 5_000,
  conservativeInputTokens: 6_000,
  maxOutputTokens: 1_500,
};
const OTHER: RequestOwner = { sessionId: "00000000-0000-4000-8000-000000000001", pid: 999_999 };

type Ctx = StoreContext & { db: Database; setNow(iso: string): void };

function context(start = "2026-12-04T10:00:00.000Z"): Ctx {
  const db = openDatabase(":memory:");
  migrate(db, MIGRATIONS);
  let now = Date.parse(start);
  return {
    db,
    secrets: new Redactor(),
    now: () => new Date(now),
    setNow(iso: string) {
      now = Date.parse(iso);
    },
  };
}

function runningTask(ctx: StoreContext): TaskId {
  const conversationId = createConversation(ctx);
  const { taskId } = createTask(ctx, {
    conversationId,
    userMessage: { content: "hello", label: "public" },
  });
  transitionTask(ctx, { taskId, to: "running" });
  return taskId;
}

function reserve(
  ctx: StoreContext,
  taskId: TaskId,
  over: Partial<typeof TOKENS> = {},
  owner?: RequestOwner,
) {
  return reserveCloudRequest(ctx, {
    taskId,
    providerId: "deepseek",
    model: "deepseek-chat",
    ...TOKENS,
    ...over,
    price: PRICE,
    limits: LIMITS,
    ...(owner === undefined ? {} : { owner }),
  });
}

function reserved(ctx: StoreContext, taskId: TaskId, owner?: RequestOwner) {
  const r = reserve(ctx, taskId, {}, owner);
  if (!r.ok) throw new Error(`expected a reservation, got ${r.reason}`);
  return r;
}

const rows = (ctx: StoreContext, sql: string, ...params: (string | number)[]) =>
  ctx.db.prepare(sql).all(...params) as Record<string, unknown>[];
const count = (ctx: StoreContext, table: string) =>
  (ctx.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

function sqlFails(
  ctx: StoreContext,
  sql: string,
  pattern: RegExp,
  ...params: (string | number | null)[]
) {
  expect(() => ctx.db.prepare(sql).run(...params)).toThrow(pattern);
}

describe("migration 3 constraints (the database's own checks)", () => {
  it("keeps the ledger append-only and one reserve/settle row per request", () => {
    const ctx = context();
    const r = reserved(ctx, runningTask(ctx));
    sqlFails(ctx, "UPDATE budget_ledger SET amount_uusd = 1", /append-only/);
    sqlFails(ctx, "DELETE FROM budget_ledger", /append-only/);
    sqlFails(
      ctx,
      `INSERT INTO budget_ledger (request_id, task_id, period_day, period_month, at, kind, amount_uusd)
       SELECT request_id, task_id, period_day, period_month, at, 'reserve', amount_uusd FROM budget_ledger`,
      /UNIQUE|does not match/,
    );
    sqlFails(ctx, "DELETE FROM model_requests", /never deleted/);
    expect(r.reservedMicroUsd).toBe(6_000);
  });

  it("refuses a reserve row that does not match its request, and any ledger row for a local request", () => {
    const ctx = context();
    const taskId = runningTask(ctx);
    const local = recordLocalRequest(ctx, {
      taskId,
      providerId: "ollama",
      model: "qwen",
      ...TOKENS,
    });
    sqlFails(
      ctx,
      `INSERT INTO budget_ledger (request_id, task_id, period_day, period_month, at, kind, amount_uusd)
       VALUES (?, ?, '2026-12-04', '2026-12', '2026-12-04T10:00:00.000Z', 'reserve', 5)`,
      /does not match an in-flight cloud request/,
      local,
      taskId,
    );
    const r = reserved(ctx, taskId);
    // Wrong amount for a genuine cloud request (a second reserve is refused either way).
    sqlFails(
      ctx,
      `INSERT INTO budget_ledger (request_id, task_id, period_day, period_month, at, kind, amount_uusd)
       VALUES (?, ?, '2026-12-04', '2026-12', '2026-12-04T10:00:00.000Z', 'reserve', 1)`,
      /does not match|UNIQUE/,
      r.requestId,
      taskId,
    );
  });

  it("rechecks the reservation amount and refuses money on local rows", () => {
    const ctx = context();
    const taskId = runningTask(ctx);
    const insert = (location: string, priceIn: number | null, reservedAmount: number | null) =>
      ctx.db
        .prepare(
          `INSERT INTO model_requests (id, task_id, provider_id, model, location, owner_session, owner_pid,
             state, estimated_input_tokens, conservative_input_tokens, max_output_tokens,
             price_input_uusd_per_mtok, price_output_uusd_per_mtok, price_effective_from,
             reserved_uusd, created_at, period_day, period_month)
           VALUES ('req_00000000-0000-4000-8000-000000000000', ?, 'p', 'm', ?, ?, 1, 'in_flight',
             5000, 6000, 1500, ?, ?, ?, ?, '2026-12-04T10:00:00.000Z', '2026-12-04', '2026-12')`,
        )
        .run(
          taskId,
          location,
          PROCESS_OWNER.sessionId,
          priceIn,
          priceIn === null ? null : 2_000_000,
          priceIn === null ? null : "2026-11-01",
          reservedAmount,
        );
    expect(() => insert("cloud", 500_000, 5_999)).toThrow(/CHECK/); // under-reserved by 1 µUSD
    expect(() => insert("local", 500_000, 6_000)).toThrow(/CHECK/);
    expect(() => insert("local", null, 6_000)).toThrow(/CHECK/);
    expect(() => insert("cloud", 500_000, 6_000)).not.toThrow();
  });

  it("refuses a wrong settled cost, any change to a finished request and to the price snapshot", () => {
    const ctx = context();
    const r = reserved(ctx, runningTask(ctx));
    sqlFails(
      ctx,
      "UPDATE model_requests SET price_input_uusd_per_mtok = 1 WHERE id = ?",
      /fixed/,
      r.requestId,
    );
    sqlFails(
      ctx,
      "UPDATE model_requests SET reserved_uusd = 1 WHERE id = ?",
      /fixed|CHECK/,
      r.requestId,
    );
    sqlFails(
      ctx,
      `UPDATE model_requests SET state = 'finished', outcome = 'completed', usage_origin = 'reported',
         reported_input_tokens = 4800, reported_output_tokens = 700, settled_uusd = 3799,
         finished_at = '2026-12-04T10:00:01.000Z' WHERE id = ?`,
      /settled cost does not match/,
      r.requestId,
    );
    settleRequest(ctx, {
      requestId: r.requestId,
      outcome: "completed",
      usage: { origin: "reported", inputTokens: 4_800, outputTokens: 700 },
    });
    sqlFails(
      ctx,
      "UPDATE model_requests SET latency_ms = 1 WHERE id = ?",
      /cannot change/,
      r.requestId,
    );
  });

  it("refuses settle rows that disagree with the finished request", () => {
    const ctx = context();
    const taskId = runningTask(ctx);
    const r = reserved(ctx, taskId);
    // Finish the request directly (unverified), but write a settle row that releases money.
    ctx.db
      .prepare(
        `UPDATE model_requests SET state = 'finished', outcome = 'failed', usage_origin = 'unavailable',
           finished_at = '2026-12-04T10:00:01.000Z' WHERE id = ?`,
      )
      .run(r.requestId);
    const settle = (basis: string, amount: number, day = "2026-12-04") =>
      ctx.db
        .prepare(
          `INSERT INTO budget_ledger (request_id, task_id, period_day, period_month, at, kind, basis, amount_uusd)
           VALUES (?, ?, ?, '2026-12', '2026-12-04T10:00:01.000Z', 'settle', ?, ?)`,
        )
        .run(r.requestId, taskId, day, basis, amount);
    expect(() => settle("unverified", -6_000)).toThrow(/CHECK|does not match/);
    expect(() => settle("reported", -6_000)).toThrow(/does not match/);
    expect(() => settle("unverified", 0, "2026-12-05")).toThrow(/does not match/);
    expect(() => settle("unverified", 0)).not.toThrow();
  });
});

describe("reservation (T1)", () => {
  it("reserves the worst case and counts open reservations in full", () => {
    const ctx = context();
    const taskId = runningTask(ctx);
    const r = reserved(ctx, taskId);
    expect(r).toMatchObject({ reservedMicroUsd: 6_000, day: "2026-12-04", month: "2026-12" });
    expect(committedSpend(ctx, { taskId, day: "2026-12-04", month: "2026-12" })).toEqual({
      task: 6_000,
      day: 6_000,
      month: 6_000,
    });
  });

  it("enforces the task limit cumulatively, at the exact µUSD boundary", () => {
    const ctx = context();
    const taskId = runningTask(ctx);
    for (let i = 0; i < 8; i++) reserved(ctx, taskId); // 48,000
    // 2,000 µUSD left: a 2,000 reservation fits exactly (conservative 0 input → 1,500 × 2 = 3,000; use input-only price instead)
    const left = reserveCloudRequest(ctx, {
      taskId,
      providerId: "deepseek",
      model: "deepseek-chat",
      estimatedInputTokens: 1,
      conservativeInputTokens: 2_000,
      maxOutputTokens: 1_500,
      price: { ...PRICE, inputMicroUsdPerMTok: 1_000_000, outputMicroUsdPerMTok: 0 },
      limits: LIMITS,
    });
    expect(left).toMatchObject({ ok: true, reservedMicroUsd: 2_000 });
    const over = reserve(ctx, taskId);
    expect(over).toMatchObject({
      ok: false,
      reason: "budget",
      details: { scope: "task", remainingMicroUsd: 0 },
    });
    expect(getTask(ctx, taskId)).toMatchObject({ status: "failed", reason: "budget" });
    expect(listTaskEvents(ctx, taskId).at(-1)?.details).toEqual({
      scope: "task",
      requiredMicroUsd: 6_000,
      committedMicroUsd: 50_000,
      limitMicroUsd: 50_000,
      remainingMicroUsd: 0,
    });
  });

  it("refuses a reservation that exceeds the remainder by one µUSD", () => {
    const ctx = context();
    const taskId = runningTask(ctx);
    const r = reserveCloudRequest(ctx, {
      taskId,
      providerId: "deepseek",
      model: "deepseek-chat",
      estimatedInputTokens: 1,
      conservativeInputTokens: 8_000,
      maxOutputTokens: 1_500,
      // 8,000 × 6.250001 = 50,000.008 → 50,001 µUSD: one over the task limit
      price: { ...PRICE, inputMicroUsdPerMTok: 6_250_001, outputMicroUsdPerMTok: 0 },
      limits: LIMITS,
    });
    expect(r).toMatchObject({ ok: false, details: { scope: "task", requiredMicroUsd: 50_001 } });
    expect(count(ctx, "model_requests")).toBe(0);
    expect(count(ctx, "budget_ledger")).toBe(0);
  });

  it("enforces the day limit across tasks and resets at 00:00:00.000Z", () => {
    const ctx = context("2026-12-04T23:00:00.000Z");
    const tasks = [runningTask(ctx), runningTask(ctx), runningTask(ctx)];
    let admitted = 0;
    for (const t of tasks) {
      // A refusal fails the task, so stop reserving for it.
      for (let i = 0; i < 8 && reserve(ctx, t).ok; i++) admitted++;
    }
    expect(admitted).toBe(16); // ⌊100,000 / 6,000⌋
    const blocked = runningTask(ctx);
    ctx.setNow("2026-12-04T23:59:59.999Z");
    expect(reserve(ctx, blocked)).toMatchObject({ ok: false, details: { scope: "day" } });
    const fresh = runningTask(ctx);
    ctx.setNow("2026-12-05T00:00:00.000Z");
    expect(reserve(ctx, fresh)).toMatchObject({ ok: true, day: "2026-12-05" });
  });

  it("enforces the month limit and resets on the 1st (UTC)", () => {
    const ctx = context("2026-12-31T23:00:00.000Z");
    const limits = { task: 50_000, day: 100_000, month: 12_000 };
    const r = (taskId: TaskId) =>
      reserveCloudRequest(ctx, {
        taskId,
        providerId: "deepseek",
        model: "deepseek-chat",
        ...TOKENS,
        price: PRICE,
        limits,
      });
    expect(r(runningTask(ctx)).ok).toBe(true);
    expect(r(runningTask(ctx)).ok).toBe(true);
    expect(r(runningTask(ctx))).toMatchObject({ ok: false, details: { scope: "month" } });
    ctx.setNow("2027-01-01T00:00:00.000Z");
    expect(r(runningTask(ctx))).toMatchObject({ ok: true, month: "2027-01" });
  });

  it("only reserves for running tasks and refuses a price not yet in effect", () => {
    const ctx = context();
    const conversationId = createConversation(ctx);
    const { taskId } = createTask(ctx, {
      conversationId,
      userMessage: { content: "x", label: "public" },
    });
    expect(() => reserve(ctx, taskId)).toThrow(/running tasks/);
    transitionTask(ctx, { taskId, to: "running" });
    expect(() =>
      reserveCloudRequest(ctx, {
        taskId,
        providerId: "deepseek",
        model: "deepseek-chat",
        ...TOKENS,
        price: { ...PRICE, effectiveFrom: "2026-12-05" },
        limits: LIMITS,
      }),
    ).toThrow(/not yet in effect/);
    expect(count(ctx, "budget_ledger")).toBe(0);
  });
});

describe("settlement (T2)", () => {
  const reported = (inputTokens: number, outputTokens: number) => ({
    origin: "reported" as const,
    inputTokens,
    outputTokens,
  });

  it("settles reported usage at the reserved price and releases the difference", () => {
    const ctx = context();
    const taskId = runningTask(ctx);
    const r = reserved(ctx, taskId);
    const s = settleRequest(ctx, {
      requestId: r.requestId,
      outcome: "completed",
      usage: reported(4_800, 700),
      latencyMs: 1200,
    });
    expect(s).toMatchObject({
      basis: "reported",
      reservedMicroUsd: 6_000,
      settledMicroUsd: 3_800,
      deltaMicroUsd: -2_200,
      overrunMicroUsd: 0,
    });
    expect(committedSpend(ctx, { taskId, day: "2026-12-04", month: "2026-12" }).task).toBe(3_800);
  });

  it("keeps the full reservation, unverified, without reported usage", () => {
    const ctx = context();
    const taskId = runningTask(ctx);
    for (const outcome of ["completed", "failed", "cancelled"] as const) {
      const r = reserved(ctx, taskId);
      const s = settleRequest(ctx, {
        requestId: r.requestId,
        outcome,
        usage: { origin: "unavailable" },
        errorKind: "timeout",
      });
      expect(s).toMatchObject({ basis: "unverified", deltaMicroUsd: 0, settledMicroUsd: null });
    }
    // estimated usage from a provider is not reported usage either
    const r = reserved(ctx, taskId);
    expect(
      settleRequest(ctx, {
        requestId: r.requestId,
        outcome: "completed",
        usage: { origin: "estimated", inputTokens: 1, outputTokens: 1 },
      }).basis,
    ).toBe("unverified");
    expect(committedSpend(ctx, { taskId, day: "2026-12-04", month: "2026-12" }).task).toBe(24_000);
  });

  it("records an overrun, which then blocks a request that no longer fits", () => {
    const ctx = context();
    const taskId = runningTask(ctx);
    for (let i = 0; i < 7; i++) reserved(ctx, taskId); // 42,000
    const r = reserved(ctx, taskId); // 48,000
    const s = settleRequest(ctx, {
      requestId: r.requestId,
      outcome: "completed",
      usage: reported(7_600, 1_500),
    });
    expect(s).toMatchObject({
      settledMicroUsd: 6_800,
      deltaMicroUsd: 800,
      overrunMicroUsd: 800,
      anomaly: null,
    });
    expect(committedSpend(ctx, { taskId, day: "2026-12-04", month: "2026-12" }).task).toBe(48_800);
    expect(
      reserve(ctx, taskId, { conservativeInputTokens: 1, estimatedInputTokens: 1 }),
    ).toMatchObject({ ok: false, reason: "budget" });
  });

  it("settles exactly once and only by the owning session", () => {
    const ctx = context();
    const taskId = runningTask(ctx);
    const r = reserved(ctx, taskId);
    expect(() =>
      settleRequest(ctx, {
        requestId: r.requestId,
        outcome: "completed",
        usage: reported(1, 1),
        owner: OTHER,
      }),
    ).toThrow(/Only the session/);
    settleRequest(ctx, {
      requestId: r.requestId,
      outcome: "completed",
      usage: reported(4_800, 700),
    });
    const before = committedSpend(ctx, { taskId, day: "2026-12-04", month: "2026-12" });
    expect(() =>
      settleRequest(ctx, { requestId: r.requestId, outcome: "completed", usage: reported(0, 0) }),
    ).toThrow(/already settled/);
    expect(committedSpend(ctx, { taskId, day: "2026-12-04", month: "2026-12" })).toEqual(before);
    expect(count(ctx, "budget_ledger")).toBe(2);
  });

  it("charges a settlement after midnight to the reservation's day and month", () => {
    const ctx = context("2026-11-30T23:59:59.000Z");
    const taskId = runningTask(ctx);
    const r = reserved(ctx, taskId);
    ctx.setNow("2026-12-01T00:00:30.000Z");
    settleRequest(ctx, {
      requestId: r.requestId,
      outcome: "completed",
      usage: reported(7_600, 1_500),
    });
    expect(committedSpend(ctx, { taskId, day: "2026-11-30", month: "2026-11" })).toMatchObject({
      day: 6_800,
      month: 6_800,
    });
    expect(committedSpend(ctx, { taskId, day: "2026-12-01", month: "2026-12" })).toMatchObject({
      day: 0,
      month: 0,
    });
  });

  it("flags anomalous usage; out-of-range counts keep the reservation (D5, P15)", () => {
    const ctx = context();
    const taskId = runningTask(ctx);
    const huge = settleRequest(ctx, {
      requestId: reserved(ctx, taskId).requestId,
      outcome: "completed",
      usage: reported(1e300, 1),
    });
    expect(huge).toMatchObject({ basis: "unverified", deltaMicroUsd: 0, anomaly: "out_of_range" });
    const over = settleRequest(ctx, {
      requestId: reserved(ctx, taskId).requestId,
      outcome: "completed",
      usage: reported(5_000, 1_600),
    });
    expect(over).toMatchObject({
      basis: "reported",
      anomaly: "output_over_limit",
      settledMicroUsd: 5_700, // 5,000 × 0.5 + 1,600 × 2 µUSD per token
      overrunMicroUsd: 0,
    });
    const low = settleRequest(ctx, {
      requestId: reserved(ctx, taskId).requestId,
      outcome: "completed",
      usage: reported(10, 10),
    });
    expect(low).toMatchObject({
      basis: "reported",
      anomaly: "input_below_estimate",
      settledMicroUsd: 25,
    });
    expect(
      rows(ctx, "SELECT usage_anomaly FROM model_requests ORDER BY created_at").map(
        (r) => r["usage_anomaly"],
      ),
    ).toEqual(["out_of_range", "output_over_limit", "input_below_estimate"]);
  });

  it("records local requests without any money", () => {
    const ctx = context();
    const taskId = runningTask(ctx);
    const id = recordLocalRequest(ctx, {
      taskId,
      providerId: "ollama",
      model: "qwen2.5:7b",
      ...TOKENS,
    });
    const s = settleRequest(ctx, {
      requestId: id,
      outcome: "completed",
      usage: reported(120, 40),
      latencyMs: 900,
    });
    expect(s).toMatchObject({
      location: "local",
      basis: "reported",
      reservedMicroUsd: null,
      settledMicroUsd: null,
      deltaMicroUsd: 0,
    });
    expect(count(ctx, "budget_ledger")).toBe(0);
    expect(
      rows(
        ctx,
        "SELECT reported_input_tokens, reported_output_tokens, latency_ms FROM model_requests",
      ),
    ).toEqual([{ reported_input_tokens: 120, reported_output_tokens: 40, latency_ms: 900 }]);
  });

  it("a settlement that fails to write leaves the request in flight and fully charged", () => {
    const ctx = context();
    const taskId = runningTask(ctx);
    const r = reserved(ctx, taskId);
    ctx.db.exec(`CREATE TEMP TRIGGER fail_settle BEFORE INSERT ON budget_ledger WHEN NEW.kind = 'settle'
                 BEGIN SELECT RAISE(ABORT, 'disk full (simulated)'); END`);
    expect(() =>
      settleRequest(ctx, { requestId: r.requestId, outcome: "completed", usage: reported(1, 1) }),
    ).toThrow(/disk full/);
    expect(rows(ctx, "SELECT state, settled_uusd FROM model_requests")).toEqual([
      { state: "in_flight", settled_uusd: null },
    ]);
    expect(committedSpend(ctx, { taskId, day: "2026-12-04", month: "2026-12" }).task).toBe(6_000);
    ctx.db.exec("DROP TRIGGER fail_settle");
    // A later restart books it as unverified (owner process treated as gone).
    expect(
      recoverAfterRestart(ctx, { owner: OTHER, isProcessAlive: () => false }).interruptedRequests,
    ).toEqual([r.requestId]);
    expect(committedSpend(ctx, { taskId, day: "2026-12-04", month: "2026-12" }).task).toBe(6_000);
  });
});

describe("clock (ADR-033, P7)", () => {
  it("refuses reservations when the clock is more than 5 minutes behind the ledger", () => {
    const ctx = context("2026-12-04T10:00:00.000Z");
    reserved(ctx, runningTask(ctx));
    ctx.setNow(
      new Date(Date.parse("2026-12-04T10:00:00.000Z") - CLOCK_TOLERANCE_MS + 1).toISOString(),
    );
    expect(reserve(ctx, runningTask(ctx)).ok).toBe(true); // within tolerance
    ctx.setNow("2026-12-04T09:54:59.999Z");
    const taskId = runningTask(ctx);
    expect(reserve(ctx, taskId)).toMatchObject({
      ok: false,
      reason: "budget_clock",
      details: { newestLedgerAt: "2026-12-04T10:00:00.000Z" },
    });
    expect(getTask(ctx, taskId)).toMatchObject({ status: "failed", reason: "budget_clock" });
  });

  it("fails closed after a forward jump is corrected, never resetting a period", () => {
    const ctx = context("2027-01-15T00:00:00.000Z"); // clock wrongly ahead
    reserved(ctx, runningTask(ctx));
    ctx.setNow("2026-12-04T10:00:00.000Z"); // corrected
    expect(reserve(ctx, runningTask(ctx))).toMatchObject({ ok: false, reason: "budget_clock" });
  });
});

describe("restart recovery (D3, D4)", () => {
  it("interrupts orphaned requests and their tasks atomically, keeping cloud reservations charged", () => {
    const ctx = context();
    const cloudTask = runningTask(ctx);
    const localTask = runningTask(ctx);
    const r = reserved(ctx, cloudTask, OTHER);
    const local = recordLocalRequest(ctx, {
      taskId: localTask,
      providerId: "ollama",
      model: "q",
      ...TOKENS,
      owner: OTHER,
    });
    const result = recoverAfterRestart(ctx, { isProcessAlive: () => false });
    expect(result.interruptedRequests.sort()).toEqual([r.requestId, local].sort());
    expect(result.interruptedTasks.sort()).toEqual([cloudTask, localTask].sort());
    expect(rows(ctx, "SELECT outcome, usage_origin FROM model_requests")).toEqual([
      { outcome: "interrupted", usage_origin: "unavailable" },
      { outcome: "interrupted", usage_origin: "unavailable" },
    ]);
    expect(rows(ctx, "SELECT kind, basis, amount_uusd FROM budget_ledger ORDER BY id")).toEqual([
      { kind: "reserve", basis: null, amount_uusd: 6_000 },
      { kind: "settle", basis: "unverified", amount_uusd: 0 },
    ]);
    expect(getTask(ctx, cloudTask)).toMatchObject({ status: "interrupted", reason: "restart" });
    // Repeated recovery changes nothing.
    expect(recoverAfterRestart(ctx, { isProcessAlive: () => false })).toEqual({
      interruptedTasks: [],
      interruptedRequests: [],
      liveRequests: [],
    });
    expect(count(ctx, "budget_ledger")).toBe(2);
  });

  it("never touches a request of this session or of a live process, nor that task", () => {
    const ctx = context();
    const mine = runningTask(ctx);
    const theirs = runningTask(ctx);
    const idle = runningTask(ctx);
    const own = reserved(ctx, mine);
    const live = reserved(ctx, theirs, OTHER);
    const result = recoverAfterRestart(ctx, { isProcessAlive: (pid) => pid === OTHER.pid });
    expect(result.liveRequests.sort()).toEqual([own.requestId, live.requestId].sort());
    expect(result.interruptedRequests).toEqual([]);
    expect(result.interruptedTasks).toEqual([idle]);
    expect(getTask(ctx, mine)?.status).toBe("running");
    expect(getTask(ctx, theirs)?.status).toBe("running");
    expect(rows(ctx, "SELECT state FROM model_requests").map((r) => r["state"])).toEqual([
      "in_flight",
      "in_flight",
    ]);
  });

  it("rolls everything back if any part fails (one top-level transaction)", () => {
    const ctx = context();
    const taskId = runningTask(ctx);
    reserved(ctx, taskId, OTHER);
    ctx.db.exec(`CREATE TEMP TRIGGER fail_task BEFORE UPDATE ON tasks
                 BEGIN SELECT RAISE(ABORT, 'simulated failure'); END`);
    expect(() => recoverAfterRestart(ctx, { isProcessAlive: () => false })).toThrow(
      /simulated failure/,
    );
    expect(rows(ctx, "SELECT state FROM model_requests")).toEqual([{ state: "in_flight" }]);
    expect(count(ctx, "budget_ledger")).toBe(1);
    expect(getTask(ctx, taskId)?.status).toBe("running");
  });

  it("keeps the phase 3 entry point working (tasks only, when no requests exist)", () => {
    const ctx = context();
    const taskId = runningTask(ctx);
    expect(markRunningInterrupted(ctx)).toEqual([taskId]);
  });

  it("detects live and dead processes conservatively", () => {
    expect(processIsAlive(process.pid)).toBe(true);
    expect(processIsAlive(2 ** 22 + 12_345)).toBe(false);
  });
});
