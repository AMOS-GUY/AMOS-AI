import { AmosError } from "../core/errors.ts";

/**
 * Money in AMOS is an integer number of micro-USD (µUSD, 1 µUSD = $0.000001) (ADR-038, P1).
 *
 *  - Amounts are parsed from decimal **strings** (never YAML or JSON numbers) with at most six
 *    decimal places, so no binary floating point ever touches money. A float parser would
 *    under-price some rates: `Math.floor(Number("0.001001") * 1e6)` is 1000, not 1001.
 *  - Prices are integer µUSD per million tokens. Cost arithmetic happens in BigInt and is divided
 *    once, at the end, rounding **up**, so rounding can never undercharge.
 *  - Results must be safe integers; anything larger is refused rather than approximated.
 */

export type MicroUsd = number;

export const MICRO_PER_USD = 1_000_000;
const MICRO_PER_USD_BIG = 1_000_000n;

/** "0", "12", "0.05", "2.000001"; no sign, exponent, separators, spaces or leading zeros. */
export const USD_DECIMAL_PATTERN = /^(0|[1-9][0-9]{0,8})(\.[0-9]{1,6})?$/;

/** Parse a USD decimal string into integer µUSD. Throws CONFIG_INVALID on anything else. */
export function parseUsd(text: unknown, what = "amount"): MicroUsd {
  if (typeof text !== "string" || !USD_DECIMAL_PATTERN.test(text)) {
    throw new AmosError("CONFIG_INVALID", `${what} must be a quoted decimal USD string.`, {
      details: { what, received: typeof text === "string" ? text.slice(0, 32) : typeof text },
      hint: 'Write it as a quoted string with at most 6 decimals, e.g. "0.05".',
    });
  }
  const [whole = "0", fraction = ""] = text.split(".");
  return toSafeMicroUsd(BigInt(whole) * MICRO_PER_USD_BIG + BigInt(fraction.padEnd(6, "0")));
}

/** Ceiling of n / d for n ≥ 0, d > 0. */
export function ceilDiv(n: bigint, d: bigint): bigint {
  if (n < 0n || d <= 0n) throw new AmosError("INTERNAL", "ceilDiv is defined for n >= 0, d > 0.");
  return (n + d - 1n) / d;
}

/** A BigInt amount as a JS number, refusing anything outside the safe-integer range. */
export function toSafeMicroUsd(value: bigint): MicroUsd {
  if (value > BigInt(Number.MAX_SAFE_INTEGER) || value < BigInt(Number.MIN_SAFE_INTEGER)) {
    throw new AmosError("BUDGET", "A money amount is outside the supported range.", {
      details: { digits: value.toString().length },
    });
  }
  return Number(value);
}

/** Exact display form: 6000 → "$0.006000", -2200 → "-$0.002200". */
export function formatUsd(micro: MicroUsd): string {
  if (!Number.isSafeInteger(micro)) throw new AmosError("INTERNAL", "Not an integer µUSD amount.");
  const abs = Math.abs(micro);
  const whole = Math.floor(abs / MICRO_PER_USD);
  const fraction = String(abs % MICRO_PER_USD).padStart(6, "0");
  return `${micro < 0 ? "-" : ""}$${whole}.${fraction}`;
}
