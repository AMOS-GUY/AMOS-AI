/**
 * Per-request token ceilings approved by the owner (ADR-029 C3, ADR-034, ADR-035). They apply to
 * every model request, local and cloud. They are ceilings, not settings: configuration cannot
 * raise them, and nothing a model says can change them (ADR-038).
 */

/** Conservative (+20%) input estimate of one rendered request must not exceed this (ADR-034). */
export const MAX_INPUT_TOKENS_PER_REQUEST = 8_000;

/**
 * Output limit sent to the provider with every request. A request asking for more is refused,
 * never clamped (ADR-038, D2). Cloud reservations always cover this full amount (P4).
 */
export const MAX_OUTPUT_TOKENS_PER_REQUEST = 1_500;

/**
 * Approved cumulative cloud spending ceilings in integer micro-USD (ADR-029 C3, ADR-033): $0.05
 * per task, $0.10 per UTC day, $2.00 per UTC month. config.yaml may set lower limits; a higher one
 * is refused until the owner approves a change to these ceilings (ADR-038 P8).
 */
export const APPROVED_BUDGET_CEILINGS_MICRO_USD = Object.freeze({
  task: 50_000,
  day: 100_000,
  month: 2_000_000,
});
