import { z } from "zod";
import { estimateTextTokens, withSafetyMargin } from "../budget/tokens.ts";
import type { ProviderConfig } from "../config/schema.ts";
import type { EgressGate } from "../core/egress-gate.ts";
import { AmosError, isAmosError } from "../core/errors.ts";
import { isLoopbackHost } from "../core/loopback.ts";
import {
  assertValidProviderRequest,
  type FinishReason,
  type HealthStatus,
  type ModelProvider,
  type ModelResponse,
  type ProviderErrorKind,
  type ProviderKind,
  type ProviderRequest,
  type ProviderStreamEvent,
  type Usage,
} from "../core/provider.ts";
import type { Logger } from "../logging/logger.ts";
import type { HttpClient, HttpResponse } from "../net/http.ts";
import { sseData } from "./sse.ts";

/**
 * The engine shared by AMOS's cloud chat providers (M1a phase 5, ADR-039). Each provider supplies
 * its own **dialect** (ADR-027: no provider is assumed to behave like another "OpenAI-compatible"
 * endpoint); this module holds only what is provably common to their documented chat-completions
 * APIs:
 *
 *   POST {baseUrl}/chat/completions
 *     { ...dialect extras, model, messages: [{ role, content }], max_tokens, stream, stream_options? }
 *     Authorization: Bearer <key>
 *   GET  {baseUrl}/models            (health only; never carries user data)
 *
 * Security properties, all tested against fake servers:
 *  - Cloud egress needs a budget reservation: the request's `budget` token is passed to
 *    `EgressGate.authorizeForProvider`, which refuses a cloud body without a genuine, unused token
 *    for this provider (ADR-038 D1). The key is read **before** the gate spends that token, so a
 *    missing key never consumes a reservation.
 *  - Bodies are built only inside the gate, from the declared message contents (SEC-07), and sent
 *    only through the shared HttpClient (timeouts, offline mode, no redirects, env-proxy refusal).
 *  - The API key goes only in the Authorization header. It is never logged, never in a URL, and
 *    registered with the redactor, so a body containing it is refused by the gate's secret scan.
 *  - Errors never contain text from the provider (a server can echo the prompt or the key); only a
 *    status code and an allow-listed error code are used, to pick the error kind.
 *  - No retries, no fallback, no tools, no model discovery. A retry needs a new reservation, so it
 *    belongs to the caller (phase 7), never to a provider.
 *  - `health()` contacts the provider only when the gate's policy enables it (cloud opt-in on and
 *    the provider enabled) and a key is set. It sends no user data.
 *
 * Usage and limits (ADR-035, ADR-038):
 *  - Usage is `reported` only when both prompt and completion token counts are non-negative
 *    integers; anything else is `unavailable`, which keeps the full reservation.
 *  - Reasoning text (`reasoning_content`) is never returned to the caller, but counts toward the
 *    client-side output stop, because providers bill it as output.
 *  - If the reported output exceeds the requested limit, the request fails, but the error (or the
 *    stream's usage event) still carries the reported usage, so settlement books the real cost and
 *    the overrun instead of silently keeping only the reservation.
 */

/** Longest single SSE line accepted (protects against unbounded buffering). */
export const MAX_SSE_LINE_BYTES = 1024 * 1024;
/** Error bodies are parsed only up to this size, and only to find an error code. */
const MAX_ERROR_BODY_CHARS = 64 * 1024;
/** Retry-After values are passed on only within this range (seconds). */
const MAX_RETRY_AFTER_SECONDS = 3_600;

export type FinishMapping = FinishReason | { readonly error: ProviderErrorKind } | null;

/** What differs between cloud chat providers. One per provider module. */
export interface ChatDialect {
  readonly kind: ProviderKind;
  /** Display name for messages and logs, e.g. "DeepSeek". */
  readonly name: string;
  /**
   * Map an HTTP error to a kind. `code` is the provider's machine-readable error code, if the body
   * had one that looks like a code; it is never shown to anyone.
   */
  errorKind(status: number, code: string | undefined): ProviderErrorKind;
  /** Map a `finish_reason` to AMOS's finish reason, an error kind, or null if unknown. */
  finishReason(reason: string): FinishMapping;
  /**
   * Fixed, provider-specific body fields sent with every request (phase 6, ADR-040): they turn
   * "thinking" off, because neither provider documents that max_tokens bounds reasoning output,
   * and the budget reservation assumes at most max_tokens of output. They can never replace the
   * core fields (model, messages, max_tokens, stream), which are written after them.
   */
  readonly requestExtras: Readonly<Record<string, unknown>>;
}

export interface SecretSource {
  get(name: string): string | undefined;
}

export interface ChatProviderDeps {
  readonly gate: EgressGate;
  readonly http: HttpClient;
  readonly secrets: SecretSource;
  readonly logger?: Logger;
}

const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const usageSchema = z.object({ prompt_tokens: count, completion_tokens: count });
const textField = z.string().nullable().optional();

const completionSchema = z.object({
  choices: z
    .array(
      z.object({
        message: z.object({ content: textField, reasoning_content: textField }),
        finish_reason: z.string().nullable(),
      }),
    )
    .length(1),
  usage: z.unknown().optional(),
});

const chunkSchema = z.object({
  choices: z
    .array(
      z.object({
        delta: z.object({ content: textField, reasoning_content: textField }).optional(),
        finish_reason: z.string().nullable().optional(),
      }),
    )
    .max(1),
  usage: z.unknown().optional(),
});

const modelsSchema = z.object({ data: z.array(z.unknown()) });

/**
 * Build a cloud chat provider for a validated `providers.<id>` entry. Refuses anything that is not
 * a cloud entry of the dialect's kind with an `apiKeyEnv` whose key is set.
 */
export function createChatCompletionsProvider(
  id: string,
  config: ProviderConfig,
  deps: ChatProviderDeps,
  dialect: ChatDialect,
): ModelProvider {
  if (config.kind !== dialect.kind) {
    throw new AmosError("CONFIG_INVALID", `Provider ${id} is not a ${dialect.name} provider.`);
  }
  // Defence in depth: the config schema already enforces these.
  const base = new URL(config.baseUrl);
  if (
    config.location !== "cloud" ||
    base.username !== "" ||
    base.password !== "" ||
    base.search !== "" ||
    base.hash !== "" ||
    (base.protocol !== "https:" && !isLoopbackHost(base.hostname))
  ) {
    throw new AmosError(
      "CONFIG_INVALID",
      `Provider ${id}: ${dialect.name} must be a cloud provider with an https baseUrl.`,
    );
  }
  if (config.apiKeyEnv === undefined) {
    throw new AmosError("CONFIG_INVALID", `Provider ${id}: apiKeyEnv is required.`, {
      hint: `Name the variable that holds the key, e.g. apiKeyEnv: ${dialect.kind === "deepseek" ? "DEEPSEEK_API_KEY" : "DASHSCOPE_API_KEY"}.`,
    });
  }
  if (deps.secrets.get(config.apiKeyEnv) === undefined) {
    throw new AmosError("SECRET_MISSING", `Secret ${config.apiKeyEnv} is not set.`, {
      details: { name: config.apiKeyEnv },
      hint: `Add ${config.apiKeyEnv}=... to secrets.env, or export it in the environment.`,
    });
  }
  return new ChatCompletionsProvider(id, base, config.apiKeyEnv, deps, dialect);
}

class ChatCompletionsProvider implements ModelProvider {
  readonly id: string;
  readonly kind: ProviderKind;
  readonly #chatUrl: URL;
  readonly #modelsUrl: URL;
  readonly #keyName: string;
  readonly #deps: ChatProviderDeps;
  readonly #dialect: ChatDialect;

  constructor(
    id: string,
    base: URL,
    keyName: string,
    deps: ChatProviderDeps,
    dialect: ChatDialect,
  ) {
    this.id = id;
    this.kind = dialect.kind;
    this.#chatUrl = endpoint(base, "chat/completions");
    this.#modelsUrl = endpoint(base, "models");
    this.#keyName = keyName;
    this.#deps = deps;
    this.#dialect = dialect;
  }

  async complete(request: ProviderRequest): Promise<ModelResponse> {
    const started = Date.now();
    let res: HttpResponse;
    try {
      res = await this.#send(request, false);
    } catch (error) {
      throw this.#toFailure(error, request.model, "complete", started);
    }
    try {
      if (res.status !== 200) throw await this.#httpFailure(res);
      const parsed = completionSchema.safeParse(safeJson(await res.text()));
      if (!parsed.success) throw this.#fail("server", "returned a malformed response.");
      const choice = parsed.data.choices[0] as z.infer<typeof completionSchema>["choices"][number];
      const usage = this.#usage(parsed.data.usage, request.model);
      const mapped =
        choice.finish_reason === null ? null : this.#dialect.finishReason(choice.finish_reason);
      if (mapped === null) {
        throw this.#fail("server", "returned an unknown finish reason.", usageDetail(usage));
      }
      if (typeof mapped === "object") {
        throw this.#fail(mapped.error, describeFinishError(mapped.error), usageDetail(usage));
      }
      const content = choice.message.content;
      if (typeof content !== "string" && mapped !== "content_filter") {
        throw this.#fail("server", "returned a response without text.", usageDetail(usage));
      }
      if (usage.origin === "reported" && usage.outputTokens > request.maxOutputTokens) {
        // The provider ignored max_tokens. Never return over-limit output silently, but keep the
        // reported usage so the real cost is settled (ADR-039).
        throw this.#fail("server", "exceeded the requested output limit.", usageDetail(usage));
      }
      this.#log("info", request.model, "complete", started, { usage: usage.origin });
      return {
        providerId: this.id,
        model: request.model,
        text: content ?? "",
        finishReason: mapped,
        usage,
      };
    } catch (error) {
      throw this.#toFailure(error, request.model, "complete", started);
    } finally {
      res.close();
    }
  }

  async *stream(request: ProviderRequest): AsyncGenerator<ProviderStreamEvent, void, undefined> {
    const started = Date.now();
    let res: HttpResponse;
    try {
      res = await this.#send(request, true);
    } catch (error) {
      yield this.#failureEvent(error, request.model, started); // rethrows cancellation/privacy/budget
      return;
    }
    let usage: Usage = { origin: "unavailable" };
    try {
      if (res.status !== 200) {
        const failure = await this.#httpFailure(res);
        this.#log("warn", request.model, "stream", started, { status: res.status });
        yield errorEvent(failure.details["kind"] as ProviderErrorKind, failure.message);
        return;
      }
      let finish: FinishMapping | undefined;
      let done = false;
      let chunks = 0;
      let generated = "";
      for await (const data of sseData(res.chunks(), MAX_SSE_LINE_BYTES)) {
        if (data === "[DONE]") {
          done = true;
          break;
        }
        const raw = safeJson(data);
        if (raw !== null && typeof raw === "object" && "error" in raw) {
          this.#log("warn", request.model, "stream", started, { outcome: "provider_error" });
          const kind = this.#dialect.errorKind(500, errorCode(raw));
          yield { type: "usage", usage };
          yield errorEvent(kind, `${this.#prefix()} reported an error during generation.`);
          return;
        }
        const chunk = chunkSchema.safeParse(raw);
        if (!chunk.success) {
          yield { type: "usage", usage };
          yield errorEvent("server", `${this.#prefix()} sent malformed stream data.`);
          return;
        }
        if (chunk.data.usage !== undefined && chunk.data.usage !== null) {
          usage = this.#usage(chunk.data.usage, request.model);
        }
        const choice = chunk.data.choices[0];
        if (choice === undefined) continue;
        const piece = choice.delta?.content ?? "";
        const reasoning = choice.delta?.reasoning_content ?? "";
        if (piece !== "" || reasoning !== "") {
          chunks++;
          generated += reasoning + piece;
          if (
            chunks > request.maxOutputTokens ||
            withSafetyMargin(estimateTextTokens(generated)) > request.maxOutputTokens
          ) {
            // Client-side stop (ADR-035): the provider is not honouring max_tokens, or the
            // conservative estimate says the limit is reached. Closing the response aborts the
            // connection. No reported usage arrives, so the full reservation stays booked.
            this.#log("warn", request.model, "stream", started, { outcome: "output_limit_stop" });
            yield { type: "usage", usage: { origin: "unavailable" } };
            yield { type: "done", finishReason: "length" };
            return;
          }
          if (piece !== "") yield { type: "text_delta", text: piece };
        }
        if (choice.finish_reason !== undefined && choice.finish_reason !== null) {
          finish ??= this.#dialect.finishReason(choice.finish_reason);
        }
      }
      // The usage event always comes before the terminal event, even when the stream failed, so
      // reported counts are settled whenever the provider sent them.
      yield { type: "usage", usage };
      if (!done) {
        this.#log("warn", request.model, "stream", started, { outcome: "premature_end" });
        yield errorEvent("network", `The ${this.#dialect.name} stream ended before completion.`);
      } else if (finish === undefined || finish === null) {
        yield errorEvent("server", `${this.#prefix()} returned no known finish reason.`);
      } else if (typeof finish === "object") {
        yield errorEvent(finish.error, `${this.#prefix()} ${describeFinishError(finish.error)}`);
      } else if (usage.origin === "reported" && usage.outputTokens > request.maxOutputTokens) {
        yield errorEvent("server", `${this.#prefix()} exceeded the requested output limit.`);
      } else {
        this.#log("info", request.model, "stream", started, { usage: usage.origin });
        yield { type: "done", finishReason: finish };
      }
    } catch (error) {
      yield this.#failureEvent(error, request.model, started);
    } finally {
      res.close();
    }
  }

  async health(signal: AbortSignal): Promise<HealthStatus> {
    const checkedAt = () => new Date().toISOString();
    // Cloud opt-in (ADR-029 rule 1): no contact at all unless the gate would allow this provider.
    if (this.#deps.gate.policy(this.id)?.enabled !== true) {
      return { state: "unavailable", checkedAt: checkedAt(), detail: "cloud use is turned off" };
    }
    const key = this.#deps.secrets.get(this.#keyName);
    if (key === undefined || !validKey(key)) {
      return { state: "unavailable", checkedAt: checkedAt(), detail: "API key not set" };
    }
    let res: HttpResponse;
    try {
      res = await this.#deps.http.request({
        url: this.#modelsUrl,
        headers: { authorization: `Bearer ${key}`, accept: "application/json" },
        signal,
      });
    } catch (error) {
      if (isAmosError(error) && error.code === "NETWORK_CANCELLED") throw error;
      const cause = isAmosError(error) ? String(error.details["cause"] ?? error.code) : "UNKNOWN";
      return { state: "unavailable", checkedAt: checkedAt(), detail: `not reachable (${cause})` };
    }
    try {
      if (res.status === 401 || res.status === 403) {
        return { state: "unavailable", checkedAt: checkedAt(), detail: "authentication failed" };
      }
      if (res.status !== 200) {
        return { state: "unavailable", checkedAt: checkedAt(), detail: `HTTP ${res.status}` };
      }
      const parsed = modelsSchema.safeParse(safeJson(await res.text()));
      return parsed.success
        ? { state: "ok", checkedAt: checkedAt(), detail: `${this.#dialect.name} reachable` }
        : { state: "degraded", checkedAt: checkedAt(), detail: "unexpected response from /models" };
    } catch (error) {
      if (isAmosError(error) && error.code === "NETWORK_CANCELLED") throw error;
      return { state: "unavailable", checkedAt: checkedAt(), detail: "health check failed" };
    } finally {
      res.close();
    }
  }

  /** Validate, read the key, pass the egress gate (privacy + budget token), send. */
  #send(request: ProviderRequest, stream: boolean): Promise<HttpResponse> {
    assertValidProviderRequest(request);
    // Before the gate: a missing or malformed key must not spend the reservation token.
    const key = this.#key();
    const items = request.messages.map((m) => ({
      label: m.label,
      content: { role: m.role, content: m.content },
    }));
    const clearance = this.#deps.gate.authorizeForProvider(
      this.id,
      items,
      (contents) => ({
        ...this.#dialect.requestExtras,
        model: request.model,
        messages: contents,
        max_tokens: request.maxOutputTokens,
        stream,
        ...(stream ? { stream_options: { include_usage: true } } : {}),
      }),
      request.budget,
    );
    return this.#deps.http.request({
      url: this.#chatUrl,
      body: clearance,
      headers: {
        authorization: `Bearer ${key}`,
        accept: stream ? "text/event-stream" : "application/json",
      },
      signal: request.signal,
    });
  }

  #key(): string {
    const key = this.#deps.secrets.get(this.#keyName);
    if (key === undefined) {
      throw new AmosError("SECRET_MISSING", `Secret ${this.#keyName} is not set.`, {
        details: { name: this.#keyName },
      });
    }
    if (!validKey(key)) {
      // Never echo the value: it is a secret even when malformed.
      throw new AmosError("CONFIG_INVALID", `Secret ${this.#keyName} is not a valid API key.`, {
        details: { name: this.#keyName },
        hint: "An API key is one line of printable characters without spaces.",
      });
    }
    return key;
  }

  /** Reported usage only when both counts are valid; logs an anomaly when a usage object is unusable. */
  #usage(raw: unknown, model: string): Usage {
    if (raw === undefined || raw === null) return { origin: "unavailable" };
    const parsed = usageSchema.safeParse(raw);
    if (!parsed.success) {
      this.#deps.logger?.warn(`${this.#dialect.kind} provider`, {
        component: "provider",
        providerId: this.id,
        model,
        outcome: "usage_unusable",
      });
      return { origin: "unavailable" };
    }
    return {
      origin: "reported",
      inputTokens: parsed.data.prompt_tokens,
      outputTokens: parsed.data.completion_tokens,
    };
  }

  /**
   * An HTTP error as a PROVIDER error. The body (bounded by the HttpClient's response cap) is
   * parsed only when it is at most 64K characters, and only for an error code.
   */
  async #httpFailure(res: HttpResponse): Promise<AmosError> {
    let code: string | undefined;
    try {
      const text = await res.text();
      if (text.length <= MAX_ERROR_BODY_CHARS) code = errorCode(safeJson(text));
    } catch {
      // The status alone decides.
    }
    const kind = this.#dialect.errorKind(res.status, code);
    const retryAfter = retryAfterSeconds(res.headers.get("retry-after"));
    return this.#fail(kind, `returned HTTP ${res.status} (${kind}).`, {
      status: res.status,
      ...(retryAfter === undefined ? {} : { retryAfterSeconds: retryAfter }),
    });
  }

  #prefix(): string {
    return this.#dialect.name;
  }

  #fail(kind: ProviderErrorKind, message: string, extra: Record<string, unknown> = {}): AmosError {
    return new AmosError("PROVIDER", `${this.id}: ${this.#dialect.name} ${message}`, {
      details: { kind, providerId: this.id, ...extra },
    });
  }

  /**
   * Map transport failures to provider error kinds. Cancellation, privacy and budget refusals,
   * missing keys and the env-proxy refusal pass through unchanged: they are not provider failures.
   */
  #toFailure(error: unknown, model: string, op: string, started: number): unknown {
    if (!isAmosError(error)) return error;
    if (error.code === "PROVIDER") {
      this.#log("warn", model, op, started, { kind: error.details["kind"] });
      return error;
    }
    const kind = transportKind(error);
    if (kind === null) return error;
    this.#log("warn", model, op, started, { kind });
    return new AmosError("PROVIDER", `${this.id}: ${describeTransport(this.#dialect.name, kind)}`, {
      details: { kind, providerId: this.id },
      cause: error,
    });
  }

  #failureEvent(error: unknown, model: string, started: number): ProviderStreamEvent {
    const mapped = this.#toFailure(error, model, "stream", started);
    if (isAmosError(mapped) && mapped.code === "PROVIDER") {
      return errorEvent(mapped.details["kind"] as ProviderErrorKind, mapped.message);
    }
    throw mapped;
  }

  #log(
    level: "info" | "warn",
    model: string,
    op: string,
    started: number,
    fields: Record<string, unknown>,
  ): void {
    this.#deps.logger?.[level](`${this.#dialect.kind} provider`, {
      component: "provider",
      providerId: this.id,
      model,
      op,
      durationMs: Date.now() - started,
      ...fields,
    });
  }
}

/** `{base}/{path}`, keeping any path the base already has (e.g. `/compatible-mode/v1`). */
function endpoint(base: URL, path: string): URL {
  const url = new URL(base.href);
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/${path}`;
  return url;
}

function validKey(key: string): boolean {
  return /^[\x21-\x7e]{8,512}$/.test(key);
}

function usageDetail(usage: Usage): Record<string, unknown> {
  return usage.origin === "reported" ? { usage } : {};
}

function errorEvent(kind: ProviderErrorKind, message: string): ProviderStreamEvent {
  return { type: "error", kind, message };
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * The provider's machine-readable error code from `{ error: { code | type } }` or `{ code }`,
 * only if it looks like a code. Messages are never read.
 */
export function errorCode(body: unknown): string | undefined {
  if (body === null || typeof body !== "object") return undefined;
  const record = body as Record<string, unknown>;
  const inner = record["error"];
  const candidates: unknown[] = [];
  if (inner !== null && typeof inner === "object") {
    const e = inner as Record<string, unknown>;
    candidates.push(e["code"], e["type"]);
  }
  candidates.push(record["code"]);
  for (const c of candidates) {
    if (typeof c === "string" && /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(c)) return c;
  }
  return undefined;
}

/** Retry-After in whole seconds (0–3,600); HTTP dates and anything else are ignored. */
export function retryAfterSeconds(value: string | null): number | undefined {
  if (value === null || !/^\d{1,7}$/.test(value.trim())) return undefined;
  const seconds = Number(value.trim());
  return seconds <= MAX_RETRY_AFTER_SECONDS ? seconds : undefined;
}

function describeFinishError(kind: ProviderErrorKind): string {
  if (kind === "unavailable") return "stopped: the service had insufficient resources.";
  if (kind === "content_filter") return "stopped the answer with its content filter.";
  return "stopped for an unsupported reason.";
}

function transportKind(error: AmosError): ProviderErrorKind | null {
  if (error.code === "NETWORK_TIMEOUT") return "timeout";
  if (error.code !== "NETWORK") return null;
  const cause = error.details["cause"];
  if (cause === "ENV_PROXY_UNSUPPORTED") return null;
  if (cause === "ECONNREFUSED") return "unavailable";
  return "network";
}

function describeTransport(name: string, kind: ProviderErrorKind): string {
  if (kind === "timeout") return `the request to ${name} timed out.`;
  if (kind === "unavailable") return `${name} is not reachable.`;
  return `the request to ${name} failed.`;
}
