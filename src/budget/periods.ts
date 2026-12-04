import { AmosError } from "../core/errors.ts";

/**
 * Budget periods in UTC (ADR-033). Keys are taken from `Date#toISOString()`, which is always UTC,
 * so the device time zone (`TZ`) can never move or reset a period.
 */
export interface UtcPeriod {
  /** The exact UTC timestamp, e.g. "2026-12-04T23:59:59.999Z". */
  readonly at: string;
  /** "2026-12-04": 00:00:00.000Z to the next 00:00:00.000Z. */
  readonly day: string;
  /** "2026-12": 00:00:00.000Z on the 1st to the 1st of the next month. */
  readonly month: string;
}

export function utcPeriod(date: Date): UtcPeriod {
  if (!(date instanceof Date) || !Number.isFinite(date.getTime())) {
    throw new AmosError("BUDGET", "The clock returned an invalid time.");
  }
  const at = date.toISOString();
  if (at.length !== 24) {
    // Years outside 0000-9999 produce an extended ISO string; refuse rather than mis-file.
    throw new AmosError("BUDGET", "The clock returned a time outside the supported range.");
  }
  return { at, day: at.slice(0, 10), month: at.slice(0, 7) };
}

/** True if "YYYY-MM-DD" is a real calendar date (refuses "2026-02-30"). */
export function isCalendarDate(text: string): boolean {
  if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(text)) return false;
  const d = new Date(`${text}T00:00:00.000Z`);
  return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === text;
}
