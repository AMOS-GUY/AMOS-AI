import { AmosError } from "./errors.ts";

/**
 * Budget reservations as unforgeable capabilities (ADR-038, design review D1).
 *
 * Privacy is enforced by construction: the transport sends only bodies carrying a genuine
 * EgressClearance. Phase 4 makes the budget work the same way. A reservation token is issued only
 * by the budget guard (src/budget/guard.ts), and only after the worst-case cost was reserved in
 * SQLite. The egress gate refuses to clear a body for a **cloud** provider unless it is handed a
 * genuine token for that provider that has not been used yet. So no cloud request byte can be sent
 * without a committed reservation, whichever code path tries.
 *
 * Properties:
 *  - Tokens are registered in a module-private WeakSet: a copied or hand-built object is refused.
 *  - A token is single-use. The gate consumes it when it issues the clearance, so a retry needs a
 *    new reservation (ADR-029 C3: every retry is a new request with its own reservation).
 *  - A token names the provider it was reserved for; it cannot clear a body for another one.
 *  - The guard revokes an unused token when the request ends without sending.
 *
 * Who may call what is enforced by tests/boundaries.test.ts: only src/budget/guard.ts issues and
 * revokes tokens, and only src/core/egress-gate.ts consumes them. Like the clearance, this stops
 * mistakes and injected instructions, not deliberately malicious AMOS code.
 */

export interface BudgetReservation {
  readonly requestId: string;
  readonly taskId: string;
  readonly providerId: string;
  readonly model: string;
  /** Reserved worst-case cost in integer micro-USD. */
  readonly reservedMicroUsd: number;
}

const issued = new WeakSet<object>();
const spent = new WeakSet<object>();

/** Called only by the budget guard, after its reservation transaction committed. */
export function issueBudgetReservation(fields: BudgetReservation): BudgetReservation {
  const token: BudgetReservation = Object.freeze({ ...fields });
  issued.add(token);
  return token;
}

/** Called only by the budget guard: make an unused token unusable (request ended or refused). */
export function revokeBudgetReservation(token: BudgetReservation | undefined): void {
  if (token !== undefined && issued.has(token)) spent.add(token);
}

/**
 * Called only by the egress gate before clearing a body for a cloud provider. Throws BUDGET unless
 * `value` is a genuine, unused token for `providerId`; on success the token is spent.
 */
export function consumeBudgetReservation(value: unknown, providerId: string): BudgetReservation {
  if (value === null || typeof value !== "object" || !issued.has(value)) {
    throw new AmosError(
      "BUDGET",
      `Refusing to send to cloud provider ${providerId} without a budget reservation.`,
      {
        details: { providerId },
        hint: "Cloud requests go through the budget guard, which reserves the worst-case cost first (ADR-038).",
      },
    );
  }
  const token = value as BudgetReservation;
  if (spent.has(token)) {
    throw new AmosError("BUDGET", "This budget reservation was already used or revoked.", {
      details: { providerId, requestId: token.requestId },
      hint: "Every attempt, including a retry, needs its own reservation (ADR-029).",
    });
  }
  if (token.providerId !== providerId) {
    throw new AmosError(
      "BUDGET",
      `This budget reservation is for ${token.providerId}, not ${providerId}.`,
      { details: { providerId, requestId: token.requestId } },
    );
  }
  spent.add(token);
  return token;
}
