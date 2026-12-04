import { AmosError } from "../core/errors.ts";
import { MAX_OUTPUT_TOKENS_PER_REQUEST } from "../core/limits.ts";
import { ceilDiv, type MicroUsd, toSafeMicroUsd } from "./money.ts";

/**
 * Prices and costs (ADR-029 rules 4-5, ADR-035, ADR-038 P2/P4).
 *
 * A price is the owner's configured rate for one provider + model, in integer µUSD per million
 * tokens, valid from `effectiveFrom` (a UTC date). Prices come only from config.yaml; never from
 * the model defaults file, a provider response or model output.
 */

export interface Price {
  readonly providerId: string;
  readonly model: string;
  readonly inputMicroUsdPerMTok: number;
  readonly outputMicroUsdPerMTok: number;
  /** "YYYY-MM-DD" (UTC). */
  readonly effectiveFrom: string;
}

/** Highest accepted price: $1,000 per million tokens, either direction. */
export const MAX_PRICE_MICRO_USD_PER_MTOK = 1_000_000_000;
/**
 * Highest token count accepted from a provider report. Larger values are treated as no usage
 * (the reservation stays, flagged as an anomaly) instead of being computed (ADR-038, D5). With the
 * price cap this keeps every cost below 2×10¹⁸ / 10⁶, so SQLite's 64-bit integers can recheck it.
 */
export const MAX_REPORTED_TOKENS = 1_000_000_000;

/**
 * The price in force for `providerId`/`model` on UTC date `day`: the entry with the latest
 * `effectiveFrom` that is on or before `day`. Future-dated entries are ignored until their date.
 * Returns undefined when none applies; the caller then refuses the request (unknown price).
 */
export function priceOn(
  prices: readonly Price[],
  providerId: string,
  model: string,
  day: string,
): Price | undefined {
  let best: Price | undefined;
  for (const p of prices) {
    if (p.providerId !== providerId || p.model !== model) continue;
    if (p.effectiveFrom > day) continue; // "YYYY-MM-DD" strings compare in date order
    if (best === undefined || p.effectiveFrom > best.effectiveFrom) best = p;
  }
  return best;
}

function assertTokens(n: number, what: string): void {
  if (!Number.isSafeInteger(n) || n < 0 || n > MAX_REPORTED_TOKENS) {
    throw new AmosError("BUDGET", `${what} is not a usable token count.`, { details: { what } });
  }
}

/** ceil((input × inPrice + output × outPrice) / 10⁶), in BigInt. Never rounds down. */
export function costMicroUsd(
  inputTokens: number,
  outputTokens: number,
  price: Pick<Price, "inputMicroUsdPerMTok" | "outputMicroUsdPerMTok">,
): MicroUsd {
  assertTokens(inputTokens, "inputTokens");
  assertTokens(outputTokens, "outputTokens");
  const numerator =
    BigInt(inputTokens) * BigInt(price.inputMicroUsdPerMTok) +
    BigInt(outputTokens) * BigInt(price.outputMicroUsdPerMTok);
  return toSafeMicroUsd(ceilDiv(numerator, 1_000_000n));
}

/**
 * Worst-case reservation for one cloud request (ADR-029 C3, ADR-035): the conservative input
 * estimate plus the **full** 1,500 output tokens, whatever the request asked for (P4). At least
 * 1 µUSD, so every cloud request leaves a ledger record even at a zero price.
 */
export function reservationMicroUsd(
  conservativeInputTokens: number,
  price: Pick<Price, "inputMicroUsdPerMTok" | "outputMicroUsdPerMTok">,
): MicroUsd {
  return Math.max(1, costMicroUsd(conservativeInputTokens, MAX_OUTPUT_TOKENS_PER_REQUEST, price));
}
