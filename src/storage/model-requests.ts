import { randomUUID } from "node:crypto";
import { z } from "zod";
import { utcPeriod } from "../budget/periods.ts";
import {
  costMicroUsd,
  MAX_REPORTED_TOKENS,
  type Price,
  reservationMicroUsd,
} from "../budget/pricing.ts";
import { AmosError } from "../core/errors.ts";
import { isId, newId, parseId, type RequestId, type TaskId } from "../core/ids.ts";
import { MAX_OUTPUT_TOKENS_PER_REQUEST } from "../core/limits.ts";
import { PROVIDER_ERROR_KINDS, type ProviderErrorKind, type Usage } from "../core/provider.ts";
import { type EventDetails, parseRow, type StoreContext } from "./context.ts";
import { transaction } from "./sqlite.ts";
import { applyTransition, requireTask } from "./tasks.ts";

/**
 * Model requests and the cloud budget ledger (M1a phase 4, ADR-029, ADR-033, ADR-035, ADR-038).
 *
 * - Every model request that is or may be sent gets a `model_requests` row: local ones without
 *   money, cloud ones with a price snapshot and a worst-case reservation.
 * - Money lives in the append-only `budget_ledger`: one `reserve` row when the request is reserved
 *   and one `settle` row when it ends. A scope's committed spend is the plain SUM of its rows, so
 *   an open reservation counts in full and a settled one at its settled cost.
 * - `reserveCloudRequest` reads the three sums and writes the reservation inside one
 *   `BEGIN IMMEDIATE` transaction, so concurrent connections or processes cannot both fit into the
 *   same remainder.
 * - Settlement is a compare-and-set on `in_flight`; the database also refuses a second settle row
 *   (UNIQUE) and recomputes the settled cost itself (migration 3 triggers).
 */

/** Identifies the process and store session that owns an in-flight request (ADR-038, D3). */
export interface RequestOwner {
  readonly sessionId: string;
  readonly pid: number;
}

/** This process. Recovery never touches requests of this session (they are live by definition). */
export const PROCESS_OWNER: RequestOwner = Object.freeze({
  sessionId: randomUUID(),
  pid: process.pid,
});

/** Cumulative limits in integer micro-USD. */
export interface BudgetLimits {
  readonly task: number;
  readonly day: number;
  readonly month: number;
}

/** How far the clock may be behind the newest ledger entry before reservations stop (ADR-033). */
export const CLOCK_TOLERANCE_MS = 5 * 60_000;

export type BudgetScope = "task" | "day" | "month";

export interface CommittedSpend {
  readonly task: number;
  readonly day: number;
  readonly month: number;
}

interface RequestBase {
  readonly taskId: TaskId;
  readonly providerId: string;
  readonly model: string;
  readonly estimatedInputTokens: number;
  readonly conservativeInputTokens: number;
  readonly maxOutputTokens: number;
  readonly owner?: RequestOwner;
}

export type LocalRequestInput = RequestBase;

export interface CloudReservationInput extends RequestBase {
  readonly price: Price;
  readonly limits: BudgetLimits;
}

export type ReservationResult =
  | {
      readonly ok: true;
      readonly requestId: RequestId;
      readonly reservedMicroUsd: number;
      readonly day: string;
      readonly month: string;
    }
  | {
      readonly ok: false;
      readonly reason: "budget" | "budget_clock";
      readonly details: EventDetails;
    };

const sumStatement = {
  task: "SELECT COALESCE(SUM(amount_uusd), 0) AS s FROM budget_ledger WHERE task_id = ?",
  day: "SELECT COALESCE(SUM(amount_uusd), 0) AS s FROM budget_ledger WHERE period_day = ?",
  month: "SELECT COALESCE(SUM(amount_uusd), 0) AS s FROM budget_ledger WHERE period_month = ?",
} as const;

/** Committed spend (open reservations in full, settled requests at their cost) in µUSD. */
export function committedSpend(
  ctx: StoreContext,
  scope: { readonly taskId: TaskId; readonly day: string; readonly month: string },
): CommittedSpend {
  const sum = (sql: string, key: string) => (ctx.db.prepare(sql).get(key) as { s: number }).s;
  return {
    task: sum(sumStatement.task, scope.taskId),
    day: sum(sumStatement.day, scope.day),
    month: sum(sumStatement.month, scope.month),
  };
}

/** The newest ledger timestamp, or null when the ledger is empty (for diagnostics, ADR-033). */
export function newestLedgerTimestamp(ctx: StoreContext): string | null {
  const row = ctx.db.prepare("SELECT MAX(at) AS m FROM budget_ledger").get() as {
    m: string | null;
  };
  return row.m;
}

function assertTokenFields(input: RequestBase): void {
  const ok =
    Number.isSafeInteger(input.estimatedInputTokens) &&
    Number.isSafeInteger(input.conservativeInputTokens) &&
    Number.isSafeInteger(input.maxOutputTokens) &&
    input.estimatedInputTokens >= 1 &&
    input.conservativeInputTokens >= input.estimatedInputTokens &&
    input.maxOutputTokens >= 1 &&
    input.maxOutputTokens <= MAX_OUTPUT_TOKENS_PER_REQUEST;
  if (!ok) throw new AmosError("INTERNAL", "Invalid token figures for a model request.");
}

function assertRunning(ctx: StoreContext, taskId: TaskId): void {
  const task = requireTask(ctx, taskId);
  if (task.status !== "running") {
    throw new AmosError("BUDGET", "Model requests are only made for running tasks.", {
      details: { taskId, status: task.status },
    });
  }
}

function insertRequest(
  ctx: StoreContext,
  id: RequestId,
  input: RequestBase,
  at: string,
  cloud: { price: Price; reserved: number } | null,
): void {
  const owner = input.owner ?? PROCESS_OWNER;
  ctx.db
    .prepare(
      `INSERT INTO model_requests (id, task_id, provider_id, model, location, owner_session,
         owner_pid, state, estimated_input_tokens, conservative_input_tokens, max_output_tokens,
         price_input_uusd_per_mtok, price_output_uusd_per_mtok, price_effective_from,
         reserved_uusd, created_at, period_day, period_month)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'in_flight', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      input.taskId,
      input.providerId,
      input.model,
      cloud === null ? "local" : "cloud",
      owner.sessionId,
      owner.pid,
      input.estimatedInputTokens,
      input.conservativeInputTokens,
      input.maxOutputTokens,
      cloud?.price.inputMicroUsdPerMTok ?? null,
      cloud?.price.outputMicroUsdPerMTok ?? null,
      cloud?.price.effectiveFrom ?? null,
      cloud?.reserved ?? null,
      at,
      at.slice(0, 10),
      at.slice(0, 7),
    );
}

/** Record a local request before it is sent. No money is involved (ADR-038 P16). */
export function recordLocalRequest(ctx: StoreContext, input: LocalRequestInput): RequestId {
  const taskId = parseId("task", input.taskId);
  assertTokenFields(input);
  const id = newId("request");
  transaction(ctx.db, () => {
    assertRunning(ctx, taskId);
    insertRequest(ctx, id, { ...input, taskId }, utcPeriod(ctx.now()).at, null);
  });
  return id;
}

/**
 * T1 (ADR-038): reserve the worst-case cost of one cloud request against the task, day and month
 * limits, atomically. On refusal nothing is reserved; the task becomes `failed` with reason
 * `budget` (or `budget_clock`) and the event records the numbers seen in this transaction.
 */
export function reserveCloudRequest(
  ctx: StoreContext,
  input: CloudReservationInput,
): ReservationResult {
  const taskId = parseId("task", input.taskId);
  assertTokenFields(input);
  const reserved = reservationMicroUsd(input.conservativeInputTokens, input.price);
  const id = newId("request");
  return transaction(ctx.db, (): ReservationResult => {
    assertRunning(ctx, taskId);
    const now = ctx.now();
    const period = utcPeriod(now);
    if (input.price.effectiveFrom > period.day) {
      throw new AmosError("BUDGET", "The price is not yet in effect for this request.");
    }
    const refuse = (reason: "budget" | "budget_clock", details: EventDetails) => {
      applyTransition(ctx, { taskId, to: "failed", reason, details });
      return { ok: false as const, reason, details };
    };
    // Clock check (ADR-033, P7): a clock well behind the newest ledger entry could make an old,
    // already spent period look fresh. Fail closed and say why.
    const newest = newestLedgerTimestamp(ctx);
    if (newest !== null && Date.parse(newest) - now.getTime() > CLOCK_TOLERANCE_MS) {
      return refuse("budget_clock", { newestLedgerAt: newest, now: period.at });
    }
    const committed = committedSpend(ctx, { taskId, day: period.day, month: period.month });
    for (const scope of ["task", "day", "month"] as const) {
      if (committed[scope] + reserved > input.limits[scope]) {
        return refuse("budget", {
          scope,
          requiredMicroUsd: reserved,
          committedMicroUsd: committed[scope],
          limitMicroUsd: input.limits[scope],
          remainingMicroUsd: input.limits[scope] - committed[scope],
        });
      }
    }
    insertRequest(ctx, id, { ...input, taskId }, period.at, { price: input.price, reserved });
    ctx.db
      .prepare(
        `INSERT INTO budget_ledger (request_id, task_id, period_day, period_month, at, kind, amount_uusd)
         VALUES (?, ?, ?, ?, ?, 'reserve', ?)`,
      )
      .run(id, taskId, period.day, period.month, period.at, reserved);
    return {
      ok: true,
      requestId: id,
      reservedMicroUsd: reserved,
      day: period.day,
      month: period.month,
    };
  });
}

/** Record a budget-related refusal that happens before any reservation (P11). */
export function refuseTask(
  ctx: StoreContext,
  taskId: TaskId,
  reason: string,
  details: EventDetails,
): void {
  transaction(ctx.db, () => {
    applyTransition(ctx, { taskId: parseId("task", taskId), to: "failed", reason, details });
  });
}

export type RequestOutcome = "completed" | "failed" | "cancelled";
export type UsageAnomaly = "out_of_range" | "output_over_limit" | "input_below_estimate";

export interface SettleInput {
  readonly requestId: RequestId;
  readonly outcome: RequestOutcome;
  readonly errorKind?: ProviderErrorKind;
  /** What the provider reported. Anything but in-range `reported` keeps the full reservation. */
  readonly usage: Usage;
  readonly latencyMs?: number;
  readonly owner?: RequestOwner;
}

export interface Settlement {
  readonly requestId: RequestId;
  readonly location: "local" | "cloud";
  readonly basis: "reported" | "unverified";
  readonly reservedMicroUsd: number | null;
  readonly settledMicroUsd: number | null;
  /** Settle row amount: settled − reserved (reported) or 0 (unverified). */
  readonly deltaMicroUsd: number;
  /** > 0 when the reported cost exceeded the reservation (ADR-035 residual risk). */
  readonly overrunMicroUsd: number;
  readonly anomaly: UsageAnomaly | null;
}

const requestRow = z.object({
  id: z.custom<RequestId>((v) => isId("request", v)),
  task_id: z.custom<TaskId>((v) => isId("task", v)),
  location: z.enum(["local", "cloud"]),
  owner_session: z.string(),
  state: z.enum(["in_flight", "finished"]),
  estimated_input_tokens: z.number().int(),
  max_output_tokens: z.number().int(),
  price_input_uusd_per_mtok: z.number().int().nullable(),
  price_output_uusd_per_mtok: z.number().int().nullable(),
  reserved_uusd: z.number().int().nullable(),
  period_day: z.string(),
  period_month: z.string(),
  created_at: z.string(),
});

function loadRequest(ctx: StoreContext, id: RequestId) {
  const row = ctx.db
    .prepare(
      `SELECT id, task_id, location, owner_session, state, estimated_input_tokens,
         max_output_tokens, price_input_uusd_per_mtok, price_output_uusd_per_mtok,
         reserved_uusd, period_day, period_month, created_at
       FROM model_requests WHERE id = ?`,
    )
    .get(id);
  if (row === undefined) {
    throw new AmosError("STORAGE", "Model request not found.", { details: { requestId: id } });
  }
  return parseRow(requestRow, row, "model request");
}

/** Classify provider usage for settlement (ADR-029, ADR-038 D5/P15). */
function classifyUsage(
  usage: Usage,
  row: { estimated_input_tokens: number; max_output_tokens: number },
): { reported: { input: number; output: number } | null; anomaly: UsageAnomaly | null } {
  if (usage.origin !== "reported") return { reported: null, anomaly: null };
  const inRange = (n: number) => Number.isSafeInteger(n) && n >= 0 && n <= MAX_REPORTED_TOKENS;
  if (!inRange(usage.inputTokens) || !inRange(usage.outputTokens)) {
    // Not computable: keep the reservation (unverified) and flag it.
    return { reported: null, anomaly: "out_of_range" };
  }
  let anomaly: UsageAnomaly | null = null;
  if (usage.outputTokens > row.max_output_tokens) anomaly = "output_over_limit";
  else if (usage.inputTokens * 4 < row.estimated_input_tokens) anomaly = "input_below_estimate";
  return { reported: { input: usage.inputTokens, output: usage.outputTokens }, anomaly };
}

/**
 * T2 (ADR-038): finish an in-flight request exactly once. Reported, in-range usage settles at the
 * reservation's price snapshot (which may release money or record an overrun); anything else —
 * missing usage, an error, a timeout, a cancellation, a stream stopped early — keeps the full
 * reservation, marked unverified. Only the owning session may settle its request.
 */
export function settleRequest(ctx: StoreContext, input: SettleInput): Settlement {
  const requestId = parseId("request", input.requestId);
  const owner = input.owner ?? PROCESS_OWNER;
  if (input.errorKind !== undefined && !PROVIDER_ERROR_KINDS.includes(input.errorKind)) {
    throw new AmosError("INTERNAL", "Unknown provider error kind.");
  }
  if (
    input.latencyMs !== undefined &&
    (!Number.isSafeInteger(input.latencyMs) || input.latencyMs < 0)
  ) {
    throw new AmosError("INTERNAL", "latencyMs must be a non-negative integer.");
  }
  return transaction(ctx.db, (): Settlement => {
    const row = loadRequest(ctx, requestId);
    if (row.owner_session !== owner.sessionId) {
      throw new AmosError("BUDGET", "Only the session that started a request may settle it.", {
        details: { requestId },
      });
    }
    if (row.state !== "in_flight") {
      throw new AmosError("BUDGET", "This model request was already settled.", {
        details: { requestId },
      });
    }
    const at = utcPeriod(ctx.now()).at;
    const { reported, anomaly } = classifyUsage(input.usage, row);
    const cloud = row.location === "cloud";
    const settled =
      cloud && reported !== null
        ? costMicroUsd(reported.input, reported.output, {
            inputMicroUsdPerMTok: row.price_input_uusd_per_mtok as number,
            outputMicroUsdPerMTok: row.price_output_uusd_per_mtok as number,
          })
        : null;
    const changed = ctx.db
      .prepare(
        `UPDATE model_requests SET state = 'finished', outcome = ?, error_kind = ?,
           usage_origin = ?, reported_input_tokens = ?, reported_output_tokens = ?,
           usage_anomaly = ?, settled_uusd = ?, finished_at = ?, latency_ms = ?
         WHERE id = ? AND state = 'in_flight' AND owner_session = ?`,
      )
      .run(
        input.outcome,
        input.errorKind ?? null,
        reported === null ? "unavailable" : "reported",
        reported?.input ?? null,
        reported?.output ?? null,
        anomaly,
        settled,
        at,
        input.latencyMs ?? null,
        requestId,
        owner.sessionId,
      ).changes;
    if (changed !== 1) {
      throw new AmosError("BUDGET", "This model request was already settled.", {
        details: { requestId },
      });
    }
    let delta = 0;
    if (cloud) {
      const reservedAmount = row.reserved_uusd as number;
      delta = settled === null ? 0 : settled - reservedAmount;
      insertSettleRow(ctx, row, at, settled === null ? "unverified" : "reported", delta);
    }
    return {
      requestId,
      location: row.location,
      basis: reported === null ? "unverified" : "reported",
      reservedMicroUsd: row.reserved_uusd,
      settledMicroUsd: settled,
      deltaMicroUsd: delta,
      overrunMicroUsd: Math.max(0, delta),
      anomaly,
    };
  });
}

function insertSettleRow(
  ctx: StoreContext,
  row: { id: RequestId; task_id: TaskId; period_day: string; period_month: string },
  at: string,
  basis: "reported" | "unverified",
  amount: number,
): void {
  // Always the reservation's task and period, even after midnight (ADR-033).
  ctx.db
    .prepare(
      `INSERT INTO budget_ledger (request_id, task_id, period_day, period_month, at, kind, basis, amount_uusd)
       VALUES (?, ?, ?, ?, ?, 'settle', ?, ?)`,
    )
    .run(row.id, row.task_id, row.period_day, row.period_month, at, basis, amount);
}

export interface InFlightRequest {
  readonly id: RequestId;
  readonly taskId: TaskId;
  readonly location: "local" | "cloud";
  readonly ownerSession: string;
  readonly ownerPid: number;
}

const inFlightRow = z
  .object({
    id: z.custom<RequestId>((v) => isId("request", v)),
    task_id: z.custom<TaskId>((v) => isId("task", v)),
    location: z.enum(["local", "cloud"]),
    owner_session: z.string(),
    owner_pid: z.number().int().positive(),
  })
  .transform(
    (r): InFlightRequest => ({
      id: r.id,
      taskId: r.task_id,
      location: r.location,
      ownerSession: r.owner_session,
      ownerPid: r.owner_pid,
    }),
  );

export function listInFlightRequests(ctx: StoreContext): InFlightRequest[] {
  return ctx.db
    .prepare(
      `SELECT id, task_id, location, owner_session, owner_pid FROM model_requests
       WHERE state = 'in_flight' ORDER BY created_at, id`,
    )
    .all()
    .map((row) => parseRow(inFlightRow, row, "model request"));
}

/**
 * Building block for restart recovery; call only inside transaction(). Finishes one orphaned
 * request as `interrupted` with no usage and, for cloud, books an unverified settlement of 0: the
 * full reservation stays charged (ADR-029: an unknown outcome is never released).
 */
export function interruptOrphanedRequest(ctx: StoreContext, request: InFlightRequest): void {
  const at = utcPeriod(ctx.now()).at;
  const changed = ctx.db
    .prepare(
      `UPDATE model_requests SET state = 'finished', outcome = 'interrupted',
         usage_origin = 'unavailable', finished_at = ?
       WHERE id = ? AND state = 'in_flight' AND owner_session = ?`,
    )
    .run(at, request.id, request.ownerSession).changes;
  if (changed !== 1) {
    throw new AmosError("STORAGE", "A model request changed during recovery.", {
      details: { requestId: request.id },
    });
  }
  if (request.location === "cloud") {
    const row = loadRequest(ctx, request.id);
    insertSettleRow(ctx, row, at, "unverified", 0);
  }
}
