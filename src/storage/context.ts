import { z } from "zod";
import { AmosError } from "../core/errors.ts";
import { type PrivacyLabel, parsePrivacyLabel } from "../core/privacy.ts";
import type { Database } from "./sqlite.ts";

/**
 * What every repository function needs (M1a phase 3, ADR-037). Repositories are plain functions
 * over one connection: no ORM, no caching, every value bound as a `?` parameter.
 */
export interface StoreContext {
  readonly db: Database;
  /** Injected clock; timestamps are stored as UTC `toISOString()` (ADR-033). */
  readonly now: () => Date;
  /**
   * Known secret values (the runtime's log Redactor). Content that contains one is refused, never
   * stored and never silently redacted (D3).
   */
  readonly secrets: { containsKnownSecret(text: string): boolean };
}

/** UTF-8 size limit for one stored message (D10). The schema enforces the same number. */
export const MAX_MESSAGE_BYTES = 256 * 1024;
/** UTF-8 size limit for one task event's JSON details. The schema enforces the same number. */
export const MAX_EVENT_DETAILS_BYTES = 4096;

export function timestamp(ctx: StoreContext): string {
  return ctx.now().toISOString();
}

/** A label that may be stored with a message: any label except `secret` (D4). */
export type StorableLabel = Exclude<PrivacyLabel, "secret">;

export function parseStorableLabel(value: unknown): StorableLabel {
  const label = parsePrivacyLabel(value);
  if (label === "secret") {
    throw new AmosError("PRIVACY_VIOLATION", "Data labelled secret is never stored.", {
      hint: "Secrets belong in secrets.env, never in a conversation.",
    });
  }
  return label;
}

/** Why content may not be stored; null when it may. Never includes the content itself. */
export function contentProblem(
  ctx: StoreContext,
  content: unknown,
): "not_text" | "too_large" | "contains_secret" | null {
  if (typeof content !== "string") return "not_text";
  if (Buffer.byteLength(content, "utf8") > MAX_MESSAGE_BYTES) return "too_large";
  if (ctx.secrets.containsKnownSecret(content)) return "contains_secret";
  return null;
}

/** Throw if `content` may not be stored (size cap, known secret). */
export function assertStorableContent(ctx: StoreContext, content: unknown): string {
  const problem = contentProblem(ctx, content);
  if (problem === "not_text") {
    throw new AmosError("STORAGE", "Message content must be text.");
  }
  if (problem === "too_large") {
    throw new AmosError("STORAGE", "The message is too large to store.", {
      details: { maxBytes: MAX_MESSAGE_BYTES },
    });
  }
  if (problem === "contains_secret") {
    // The message names no value: the point is not to repeat the secret anywhere.
    throw new AmosError("PRIVACY_VIOLATION", "The message contains a known secret value.", {
      hint: "Remove the secret and send the message again. Secrets are never stored.",
    });
  }
  return content as string;
}

/** Short machine-readable code (`input_too_large`), never free text. Same shape as the schema. */
const reasonSchema = z.string().regex(/^[a-z0-9_]{1,64}$/);

export function parseReason(value: unknown): string {
  const parsed = reasonSchema.safeParse(value);
  if (!parsed.success) {
    throw new AmosError("STORAGE", "A task reason must be a short lowercase code.", {
      details: { received: typeof value === "string" ? value.slice(0, 64) : typeof value },
    });
  }
  return parsed.data;
}

/** Event details: a flat object of non-sensitive metadata. Never content. */
export type EventDetails = Readonly<Record<string, string | number | boolean | null>>;

const detailsSchema = z.record(
  z.string().max(64),
  z.union([z.string().max(256), z.number().finite(), z.boolean(), z.null()]),
);

export function serializeDetails(
  ctx: StoreContext,
  details: EventDetails | undefined,
): string | null {
  if (details === undefined) return null;
  const parsed = detailsSchema.safeParse(details);
  if (!parsed.success) {
    throw new AmosError("STORAGE", "Task event details must be a flat object of short values.");
  }
  const json = JSON.stringify(parsed.data);
  if (Buffer.byteLength(json, "utf8") > MAX_EVENT_DETAILS_BYTES) {
    throw new AmosError("STORAGE", "Task event details are too large.", {
      details: { maxBytes: MAX_EVENT_DETAILS_BYTES },
    });
  }
  if (ctx.secrets.containsKnownSecret(json)) {
    throw new AmosError("PRIVACY_VIOLATION", "Task event details contain a known secret value.");
  }
  return json;
}

/** Parse a database row with a zod schema; a row that does not match is a STORAGE error. */
export function parseRow<T>(schema: z.ZodType<T>, row: unknown, what: string): T {
  const parsed = schema.safeParse(row);
  if (!parsed.success) {
    throw new AmosError("STORAGE", `A stored ${what} has an unexpected shape.`, {
      details: { issues: parsed.error.issues.length },
    });
  }
  return parsed.data;
}
