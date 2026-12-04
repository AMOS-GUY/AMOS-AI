import type { AmosConfig } from "../config/schema.ts";
import {
  type BudgetReservation,
  issueBudgetReservation,
  revokeBudgetReservation,
} from "../core/budget-reservation.ts";
import type { EgressGate } from "../core/egress-gate.ts";
import { AmosError, isAmosError } from "../core/errors.ts";
import type { RequestId, TaskId } from "../core/ids.ts";
import {
  assertValidProviderRequest,
  type ModelProvider,
  type ModelResponse,
  PROVIDER_ERROR_KINDS,
  type ProviderErrorKind,
  type ProviderRequest,
  type ProviderStreamEvent,
  type Usage,
  usageSchema,
} from "../core/provider.ts";
import type { Logger } from "../logging/logger.ts";
import type { StoreContext } from "../storage/context.ts";
import {
  type BudgetLimits,
  type RequestOutcome,
  type RequestOwner,
  recordLocalRequest,
  refuseTask,
  reserveCloudRequest,
  type Settlement,
  settleRequest,
} from "../storage/model-requests.ts";
import { parseUsd } from "./money.ts";
import { utcPeriod } from "./periods.ts";
import { type Price, priceOn } from "./pricing.ts";
import { estimateRequestInput } from "./tokens.ts";

/**
 * The metered-request guard (M1a phase 4, ADR-038): the one way AMOS sends a model request.
 *
 * Lifecycle for every request, local or cloud:
 *  1. Output limit: at most 1,500 tokens, refused (never clamped) above that (D2).
 *  2. Input limit: the conservative (+20%) estimate of the exact messages must be ≤ 8,000;
 *     otherwise the task fails `input_too_large` and nothing is reserved or sent (ADR-034).
 *  3. Cloud only: the cloud opt-in must be on (`cloud_disabled` otherwise).
 *  4. Privacy: the egress gate's decision for these labels, before any money is booked.
 *  5. Cloud only: a configured price in effect on the request's UTC date (`price_unknown`).
 *  6. Cloud only: atomic reservation of the worst case against task, day and month (T1). A refusal
 *     fails the task with `budget`/`budget_clock`. Local: the request is recorded without money.
 *  7. Cloud only: an unforgeable, single-use reservation token is issued for this provider. The
 *     gate refuses to clear a cloud body without it, so no other path can send (D1).
 *  8. The provider call, outside any transaction.
 *  9. Settlement in `finally` (T2): reported usage settles at the reserved price; anything else
 *     (no usage, error, timeout, cancellation, early stop) keeps the full reservation, unverified.
 *
 * If settlement itself fails (for example the disk is full), the request stays in flight and fully
 * charged until restart recovery books it as unverified. The failure is logged, never hidden.
 */

export interface BudgetPolicy {
  readonly cloudEnabled: boolean;
  readonly limits: BudgetLimits;
  readonly prices: readonly Price[];
}

/** The validated config's cloud, budget and pricing sections as integer micro-USD. */
export function budgetPolicyFromConfig(config: AmosConfig): BudgetPolicy {
  return Object.freeze({
    cloudEnabled: config.cloud.enabled,
    limits: Object.freeze({
      task: parseUsd(config.budget.perTaskUsd, "budget.perTaskUsd"),
      day: parseUsd(config.budget.perDayUsd, "budget.perDayUsd"),
      month: parseUsd(config.budget.perMonthUsd, "budget.perMonthUsd"),
    }),
    prices: Object.freeze(
      config.pricing.map((p) =>
        Object.freeze({
          providerId: p.provider,
          model: p.model,
          inputMicroUsdPerMTok: parseUsd(p.inputUsdPerMillionTokens, "inputUsdPerMillionTokens"),
          outputMicroUsdPerMTok: parseUsd(p.outputUsdPerMillionTokens, "outputUsdPerMillionTokens"),
          effectiveFrom: p.effectiveFrom,
        }),
      ),
    ),
  });
}

export interface BudgetGuardDeps {
  readonly store: StoreContext;
  readonly gate: EgressGate;
  readonly policy: BudgetPolicy;
  readonly logger?: Logger;
  /** Defaults to this process (PROCESS_OWNER). */
  readonly owner?: RequestOwner;
}

export interface MeteredRequest {
  readonly taskId: TaskId;
  readonly provider: ModelProvider;
  /** The request without a budget token; the guard adds one for cloud providers. */
  readonly request: Omit<ProviderRequest, "budget">;
}

interface Prepared {
  readonly requestId: RequestId;
  readonly request: ProviderRequest;
  readonly token: BudgetReservation | undefined;
  readonly started: number;
}

export class BudgetGuard {
  readonly #deps: BudgetGuardDeps;

  constructor(deps: BudgetGuardDeps) {
    this.#deps = deps;
  }

  /** A complete (non-streamed) request through the full lifecycle. */
  async complete(input: MeteredRequest): Promise<ModelResponse> {
    const prepared = this.#prepare(input);
    let usage: Usage = { origin: "unavailable" };
    let outcome: RequestOutcome = "failed";
    let errorKind: ProviderErrorKind | undefined;
    try {
      const response = await input.provider.complete(prepared.request);
      usage = response.usage;
      outcome = "completed";
      return response;
    } catch (error) {
      outcome = isCancellation(error) ? "cancelled" : "failed";
      errorKind = providerErrorKind(error);
      // A provider error may still carry the usage the provider reported (for example when it
      // ignored max_tokens). ADR-029: a failed attempt keeps its reservation unless usage is
      // reported, so reported usage is settled, and an overrun is booked rather than hidden.
      usage = reportedUsageOf(error);
      throw error;
    } finally {
      this.#finish(prepared, outcome, usage, errorKind);
    }
  }

  /** A streamed request. Settlement runs when the stream ends, fails or is abandoned early. */
  async *stream(input: MeteredRequest): AsyncGenerator<ProviderStreamEvent, void, undefined> {
    if (typeof input.provider.stream !== "function") {
      throw new AmosError("PROVIDER", `${input.provider.id} does not support streaming.`);
    }
    const prepared = this.#prepare(input);
    let usage: Usage = { origin: "unavailable" };
    let outcome: RequestOutcome | undefined;
    let errorKind: ProviderErrorKind | undefined;
    try {
      for await (const event of input.provider.stream(prepared.request)) {
        if (event.type === "usage") usage = event.usage;
        else if (event.type === "done") outcome = "completed";
        else if (event.type === "error") {
          outcome = "failed";
          errorKind = event.kind;
        }
        yield event;
      }
    } catch (error) {
      outcome = isCancellation(error) ? "cancelled" : "failed";
      errorKind = providerErrorKind(error);
      throw error;
    } finally {
      // No terminal event: the consumer stopped reading (or the stream broke off).
      this.#finish(prepared, outcome ?? "cancelled", usage, errorKind);
    }
  }

  #prepare(input: MeteredRequest): Prepared {
    const { store, gate, policy } = this.#deps;
    const { taskId, provider } = input;
    const base: ProviderRequest = { ...input.request };
    if ("budget" in (input.request as object)) {
      throw new AmosError("BUDGET", "Callers cannot supply a budget reservation.");
    }
    // 1. Output ceiling (TOKEN_LIMIT) and request shape.
    try {
      assertValidProviderRequest(base);
    } catch (error) {
      if (isAmosError(error) && error.code === "TOKEN_LIMIT") {
        refuseTask(store, taskId, "output_too_large", {
          requested: base.maxOutputTokens,
          limit: Number(error.details["limit"]),
        });
      }
      throw error;
    }
    // 2. Input ceiling, from the exact messages that will be sent (ADR-034/035).
    const estimate = estimateRequestInput(base.messages);
    if (!estimate.fits) {
      refuseTask(store, taskId, "input_too_large", {
        estimatedTokens: estimate.estimated,
        conservativeTokens: estimate.conservative,
        limit: estimate.limit,
      });
      throw new AmosError(
        "TOKEN_LIMIT",
        `The request is too large: about ${estimate.conservative} tokens with the safety margin, over the ${estimate.limit} limit.`,
        {
          details: { conservativeTokens: estimate.conservative, limit: estimate.limit },
          hint: "Shorten the message or start a new conversation. Nothing was sent or trimmed.",
        },
      );
    }
    const location = gate.policy(provider.id)?.location;
    if (location === undefined) {
      throw new AmosError("PRIVACY_VIOLATION", `Unknown provider "${provider.id}".`);
    }
    const tokens = {
      taskId,
      providerId: provider.id,
      model: base.model,
      estimatedInputTokens: estimate.estimated,
      conservativeInputTokens: estimate.conservative,
      maxOutputTokens: base.maxOutputTokens,
      ...(this.#deps.owner === undefined ? {} : { owner: this.#deps.owner }),
    };
    if (location === "local") {
      gate.precheck(
        provider.id,
        base.messages.map((m) => m.label),
      );
      const requestId = recordLocalRequest(store, tokens);
      return { requestId, request: base, token: undefined, started: Date.now() };
    }
    // 3. Cloud opt-in.
    if (!policy.cloudEnabled) {
      refuseTask(store, taskId, "cloud_disabled", { providerId: provider.id });
      throw new AmosError("BUDGET", "Cloud use is turned off (cloud.enabled is false).", {
        details: { providerId: provider.id },
        hint: "Cloud is opt-in (ADR-029). Use a local model, or set cloud.enabled: true.",
      });
    }
    // 4. Privacy, before any money is booked.
    gate.precheck(
      provider.id,
      base.messages.map((m) => m.label),
    );
    // 5. Price in effect on the request's UTC date.
    const price = priceOn(policy.prices, provider.id, base.model, utcPeriod(store.now()).day);
    if (price === undefined) {
      refuseTask(store, taskId, "price_unknown", { providerId: provider.id, model: base.model });
      throw new AmosError("BUDGET", `No price is configured for ${provider.id} / ${base.model}.`, {
        details: { providerId: provider.id, model: base.model },
        hint: "Add a dated entry under pricing: in config.yaml. Unknown price means no request (ADR-029).",
      });
    }
    // 6. Atomic reservation (T1).
    const reservation = reserveCloudRequest(store, { ...tokens, price, limits: policy.limits });
    if (!reservation.ok) {
      throw new AmosError(
        "BUDGET",
        reservation.reason === "budget_clock"
          ? "The system clock is behind the budget ledger; cloud requests are paused."
          : `The request does not fit the remaining ${String(reservation.details["scope"])} budget.`,
        {
          details: { reason: reservation.reason, ...reservation.details },
          hint:
            reservation.reason === "budget_clock"
              ? "Check the system time. Budgets never reset because the clock moved (ADR-033)."
              : "Budgets block, they don't warn (ADR-029). Wait for the next UTC period or use a local model.",
        },
      );
    }
    // 7. The token that lets the gate clear exactly one cloud body for this provider.
    const token = issueBudgetReservation({
      requestId: reservation.requestId,
      taskId,
      providerId: provider.id,
      model: base.model,
      reservedMicroUsd: reservation.reservedMicroUsd,
    });
    return {
      requestId: reservation.requestId,
      request: { ...base, budget: token },
      token,
      started: Date.now(),
    };
  }

  #finish(
    prepared: Prepared,
    outcome: RequestOutcome,
    usage: Usage,
    errorKind: ProviderErrorKind | undefined,
  ): Settlement | undefined {
    revokeBudgetReservation(prepared.token);
    const { logger } = this.#deps;
    try {
      const settlement = settleRequest(this.#deps.store, {
        requestId: prepared.requestId,
        outcome,
        usage,
        latencyMs: Math.max(0, Date.now() - prepared.started),
        ...(errorKind === undefined ? {} : { errorKind }),
        ...(this.#deps.owner === undefined ? {} : { owner: this.#deps.owner }),
      });
      if (settlement.overrunMicroUsd > 0) {
        logger?.warn("budget overrun: reported cost exceeded the reservation", {
          requestId: settlement.requestId,
          reservedMicroUsd: settlement.reservedMicroUsd,
          settledMicroUsd: settlement.settledMicroUsd,
          overrunMicroUsd: settlement.overrunMicroUsd,
        });
      }
      if (settlement.anomaly !== null) {
        logger?.warn("provider usage looks anomalous", {
          requestId: settlement.requestId,
          anomaly: settlement.anomaly,
          basis: settlement.basis,
        });
      }
      return settlement;
    } catch (error) {
      // The request stays in flight and fully charged; restart recovery books it unverified.
      logger?.error("settlement failed; the reservation stays booked", {
        requestId: prepared.requestId,
        code: isAmosError(error) ? error.code : "INTERNAL",
      });
      return undefined;
    }
  }
}

function isCancellation(error: unknown): boolean {
  return isAmosError(error) && error.code === "NETWORK_CANCELLED";
}

/** Usage a PROVIDER error carries in `details.usage`, if it is valid provider-reported usage. */
function reportedUsageOf(error: unknown): Usage {
  if (!isAmosError(error) || error.code !== "PROVIDER") return { origin: "unavailable" };
  const parsed = usageSchema.safeParse(error.details["usage"]);
  return parsed.success && parsed.data.origin === "reported"
    ? parsed.data
    : { origin: "unavailable" };
}

function providerErrorKind(error: unknown): ProviderErrorKind | undefined {
  if (!isAmosError(error)) return undefined;
  const kind = error.details["kind"];
  return typeof kind === "string" && (PROVIDER_ERROR_KINDS as readonly string[]).includes(kind)
    ? (kind as ProviderErrorKind)
    : undefined;
}
