import { z } from "zod";
import type { BudgetReservation } from "./budget-reservation.ts";
import { AmosError } from "./errors.ts";
import { MAX_OUTPUT_TOKENS_PER_REQUEST } from "./limits.ts";
import { type PrivacyLabel, parsePrivacyLabel } from "./privacy.ts";

/**
 * Provider foundation (docs/ARCHITECTURE.md §8; ADR-025, ADR-027; M1a phase 1).
 *
 * Capabilities are data — from the shipped model defaults file or the owner's config — never
 * something a provider implementation declares about itself. They are **selection metadata, not
 * authorisation**: no capability lets a request bypass the privacy labels, the egress gate, cloud
 * opt-in, budgets, input limits or permissions. Those are decided elsewhere (ADR-006, ADR-028).
 *
 * Phase 1 defines types and contracts only. No provider implementation exists yet.
 */

/** Provider families supported in M1, each with its own implementation (C2, ADR-027). */
export const PROVIDER_KINDS = ["ollama", "deepseek", "model-studio"] as const;
export type ProviderKind = (typeof PROVIDER_KINDS)[number];

/**
 * Families that are only ever remote services. They can never be configured as `location: local`,
 * even with a loopback URL — a loopback endpoint for them would be a proxy to the cloud, and
 * `local` would let local_only data through the egress gate.
 */
export const CLOUD_ONLY_PROVIDER_KINDS: ReadonlySet<ProviderKind> = new Set([
  "deepseek",
  "model-studio",
]);

// Conservative defaults: a capability is off unless the defaults file or config states it.
export const modelCapabilitiesSchema = z
  .object({
    streaming: z.enum(["full", "text_only", "none"]).default("none"),
    toolCalling: z.enum(["native", "none"]).default("none"),
    parallelToolCalls: z.boolean().default(false),
    structuredOutput: z.enum(["json_schema", "json_object", "none"]).default("none"),
    vision: z.boolean().default(false),
    reasoningOutput: z.boolean().default(false),
    contextWindow: z.number().int().positive(),
    maxOutputTokens: z.number().int().positive(),
  })
  .strict()
  .refine((c) => c.maxOutputTokens <= c.contextWindow, {
    message: "maxOutputTokens cannot exceed contextWindow",
    path: ["maxOutputTokens"],
  })
  .refine((c) => !c.parallelToolCalls || c.toolCalling === "native", {
    message: "parallelToolCalls requires toolCalling: native",
    path: ["parallelToolCalls"],
  });

export type ModelCapabilities = z.infer<typeof modelCapabilitiesSchema>;

/** Where a provider runs; feeds the privacy egress gate. */
export type ProviderLocation = "local" | "cloud";

export const PROVIDER_ERROR_KINDS = [
  "network",
  "timeout",
  "rate_limited",
  "auth",
  "quota",
  "invalid_request",
  "content_filter",
  "server",
  "unavailable",
] as const;

export type ProviderErrorKind = (typeof PROVIDER_ERROR_KINDS)[number];

const RETRYABLE: ReadonlySet<ProviderErrorKind> = new Set([
  "network",
  "timeout",
  "rate_limited",
  "server",
  "unavailable",
]);

/** Whether retrying the same request can plausibly succeed. auth/quota/invalid input never will. */
export function isRetryableProviderError(kind: ProviderErrorKind): boolean {
  return RETRYABLE.has(kind);
}

/** What a task needs from a model; used to filter candidates before routing. */
export interface ModelRequirements {
  readonly toolCalling?: boolean;
  readonly structuredOutput?: boolean;
  readonly minContextWindow?: number;
}

export function meetsRequirements(caps: ModelCapabilities, req: ModelRequirements): boolean {
  if (req.toolCalling && caps.toolCalling !== "native") return false;
  if (req.structuredOutput && caps.structuredOutput === "none") return false;
  if (req.minContextWindow !== undefined && caps.contextWindow < req.minContextWindow) return false;
  return true;
}

// ---------------------------------------------------------------------------------------------
// Usage
// ---------------------------------------------------------------------------------------------

/**
 * Where token counts come from (ADR-029, ADR-035):
 *  - `reported`: the provider returned them; the reference for settlement.
 *  - `estimated`: AMOS computed them; never presented as provider-reported.
 *  - `unavailable`: no counts at all; budget settlement keeps the full reservation ("unverified").
 */
export const USAGE_ORIGINS = ["reported", "estimated", "unavailable"] as const;
export type UsageOrigin = (typeof USAGE_ORIGINS)[number];

const tokenCount = z.number().int().nonnegative();

export const usageSchema = z.discriminatedUnion("origin", [
  z
    .object({ origin: z.literal("reported"), inputTokens: tokenCount, outputTokens: tokenCount })
    .strict(),
  z
    .object({ origin: z.literal("estimated"), inputTokens: tokenCount, outputTokens: tokenCount })
    .strict(),
  z.object({ origin: z.literal("unavailable") }).strict(),
]);
export type Usage = z.infer<typeof usageSchema>;

// ---------------------------------------------------------------------------------------------
// Requests and responses
// ---------------------------------------------------------------------------------------------

export const MESSAGE_ROLES = ["system", "user", "assistant"] as const;
export type MessageRole = (typeof MESSAGE_ROLES)[number];

/** One message as handed to a provider. Every message carries its privacy label (ADR-028). */
export interface ProviderMessage {
  readonly role: MessageRole;
  readonly content: string;
  readonly label: PrivacyLabel;
}

export interface ProviderRequest {
  readonly model: string;
  readonly messages: readonly ProviderMessage[];
  /**
   * Explicit, required output limit for this request, passed to the provider in its own
   * parameter. At most MAX_OUTPUT_TOKENS_PER_REQUEST (1,500, ADR-029/035): a larger value is
   * refused by `assertValidProviderRequest`, never clamped (ADR-038).
   */
  readonly maxOutputTokens: number;
  readonly signal: AbortSignal;
  /**
   * The budget reservation for this request, issued by the budget guard (src/budget/guard.ts)
   * after it reserved the worst-case cost. Required for cloud providers: the egress gate refuses
   * to clear a body for a cloud provider without a genuine, unused reservation (ADR-038, D1).
   * Local providers ignore it.
   */
  readonly budget?: BudgetReservation;
}

/** Validate a request's shape before any provider sees it. Throws on anything malformed. */
export function assertValidProviderRequest(request: ProviderRequest): void {
  const fail = (message: string) => {
    throw new AmosError("INTERNAL", `Invalid provider request: ${message}.`);
  };
  if (typeof request.model !== "string" || request.model.trim() === "") fail("model is required");
  if (!Array.isArray(request.messages) || request.messages.length === 0) {
    fail("at least one message is required");
  }
  for (const [i, m] of request.messages.entries()) {
    if (!(MESSAGE_ROLES as readonly string[]).includes(m?.role))
      fail(`messages[${i}].role is invalid`);
    if (typeof m.content !== "string") fail(`messages[${i}].content must be text`);
    parsePrivacyLabel(m.label); // throws PRIVACY_VIOLATION on a missing or unknown label
  }
  if (!Number.isInteger(request.maxOutputTokens) || request.maxOutputTokens <= 0) {
    fail("maxOutputTokens must be a positive integer");
  }
  if (request.maxOutputTokens > MAX_OUTPUT_TOKENS_PER_REQUEST) {
    throw new AmosError(
      "TOKEN_LIMIT",
      `A model request may ask for at most ${MAX_OUTPUT_TOKENS_PER_REQUEST} output tokens (requested ${request.maxOutputTokens}).`,
      {
        details: { requested: request.maxOutputTokens, limit: MAX_OUTPUT_TOKENS_PER_REQUEST },
        hint: "The output limit is an approved per-request ceiling (ADR-029); it is never raised or clamped.",
      },
    );
  }
  if (!(request.signal instanceof AbortSignal)) fail("an AbortSignal is required");
}

export const FINISH_REASONS = ["stop", "length", "content_filter"] as const;
export type FinishReason = (typeof FINISH_REASONS)[number];

/** A complete (non-streamed) model response. */
export interface ModelResponse {
  readonly providerId: string;
  readonly model: string;
  readonly text: string;
  readonly finishReason: FinishReason;
  readonly usage: Usage;
}

/**
 * Minimal streaming contract (no transport in phase 1). A valid stream is: any number of
 * `text_delta`, at most one `usage`, then exactly one terminal event (`done` or `error`), last.
 */
export type ProviderStreamEvent =
  | { readonly type: "text_delta"; readonly text: string }
  | { readonly type: "usage"; readonly usage: Usage }
  | { readonly type: "done"; readonly finishReason: FinishReason }
  | { readonly type: "error"; readonly kind: ProviderErrorKind; readonly message: string };

/** Check a complete event sequence against the streaming contract. Throws describing the fault. */
export function assertValidStreamSequence(events: readonly ProviderStreamEvent[]): void {
  const fail = (message: string) => {
    throw new AmosError("INTERNAL", `Invalid provider stream: ${message}.`);
  };
  if (events.length === 0) fail("no events");
  let usageSeen = false;
  events.forEach((e, i) => {
    const last = i === events.length - 1;
    switch (e.type) {
      case "text_delta":
        if (last) fail("stream ended without a done or error event");
        break;
      case "usage":
        if (usageSeen) fail("more than one usage event");
        usageSeen = true;
        usageSchema.parse(e.usage);
        if (last) fail("stream ended without a done or error event");
        break;
      case "done":
      case "error":
        if (!last) fail(`a terminal ${e.type} event must be last`);
        break;
      default:
        fail("unknown event type");
    }
  });
}

// ---------------------------------------------------------------------------------------------
// Health
// ---------------------------------------------------------------------------------------------

export const HEALTH_STATES = ["ok", "degraded", "unavailable"] as const;
export type HealthState = (typeof HEALTH_STATES)[number];

export const healthStatusSchema = z
  .object({
    state: z.enum(HEALTH_STATES),
    /** UTC ISO 8601 timestamp. */
    checkedAt: z.iso.datetime(),
    /** Short, non-sensitive explanation (never a key, URL with credentials or response body). */
    detail: z.string().max(500).optional(),
  })
  .strict();
export type HealthStatus = z.infer<typeof healthStatusSchema>;

// ---------------------------------------------------------------------------------------------
// The provider interface
// ---------------------------------------------------------------------------------------------

/**
 * What every provider implementation (Ollama, DeepSeek, Model Studio) provides. Implementations
 * arrive in later phases; each must build its request body only through
 * `EgressGate.authorizeForProvider` and send it only through `HttpClient` (ADR-017, boundary test).
 *
 * Deliberately absent: capabilities. They come from data (ADR-025), not from the implementation.
 */
export interface ModelProvider {
  /** The configured provider id (the key under `providers:` in config). */
  readonly id: string;
  readonly kind: ProviderKind;
  /** Complete response. */
  complete(request: ProviderRequest): Promise<ModelResponse>;
  /** Streamed response; present only if the implementation supports streaming. */
  stream?(request: ProviderRequest): AsyncIterable<ProviderStreamEvent>;
  /** Cheap reachability check; never sends user data. */
  health(signal: AbortSignal): Promise<HealthStatus>;
}
