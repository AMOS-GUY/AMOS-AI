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
  type ProviderRequest,
  type ProviderStreamEvent,
  type Usage,
} from "../core/provider.ts";
import type { Logger } from "../logging/logger.ts";
import type { HttpClient, HttpResponse } from "../net/http.ts";

/**
 * Ollama provider (M1a phase 2, ADR-036) — Ollama's native HTTP API:
 *   POST /api/chat     { model, messages, stream, options: { num_predict } }
 *   GET  /api/version  { version }
 *
 * The API shape is taken from Ollama's public documentation and verified here only against a fake
 * server; no real Ollama installation has been tested yet.
 *
 * Security properties:
 *  - Local-only: refuses any configuration that is not `location: local` on a loopback server root.
 *  - The request body is built only inside `EgressGate.authorizeForProvider` and sent only through
 *    the shared `HttpClient` (timeouts, offline mode, env-proxy refusal, no redirects).
 *  - Privacy labels stay in AMOS; only role + content are sent.
 *  - No retries, no fallback, no model downloads or discovery, no tools.
 *  - Errors never include text supplied by the server (a misbehaving server could echo the
 *    prompt); logs carry metadata only, never message content.
 *  - Not set: `num_ctx`. Ollama applies its own default context size and truncates longer prompts
 *    itself, so AMOS's input gate (phase 7) must keep requests within the model's configured
 *    contextWindow. Phase 2 does not enforce the context window.
 */

/*
 * Client-side output stop (ADR-035, ADR-038 P13): if the server ignores `num_predict`, AMOS ends
 * the stream with `length` once either (a) more text chunks than the limit arrived (Ollama sends
 * about one generated token per chunk) or (b) the conservative (+20%) estimate of the streamed
 * text exceeds the limit, using the shared phase 4 estimator. It replaced the provisional
 * 32-characters-per-token rule of ADR-036. The estimator over-counts on purpose, so a long answer
 * can be stopped before the server's own limit; that is the approved, conservative direction.
 */
/** Longest single NDJSON line accepted from the stream (protects against unbounded buffering). */
const MAX_LINE_BYTES = 1024 * 1024;

const countSchema = z.number().int().nonnegative();

const chatResponseSchema = z.object({
  message: z.object({ role: z.literal("assistant"), content: z.string() }),
  done: z.literal(true),
  done_reason: z.string().optional(),
  prompt_eval_count: countSchema.optional(),
  eval_count: countSchema.optional(),
});

const chunkSchema = z.object({
  message: z.object({ content: z.string() }).optional(),
  done: z.boolean(),
  done_reason: z.string().optional(),
  prompt_eval_count: countSchema.optional(),
  eval_count: countSchema.optional(),
});

const versionSchema = z.object({ version: z.string().min(1).max(64) });

export interface OllamaProviderDeps {
  readonly gate: EgressGate;
  readonly http: HttpClient;
  readonly logger?: Logger;
}

/** Build the Ollama provider for a validated `providers.<id>` config entry. */
export function createOllamaProvider(
  id: string,
  config: ProviderConfig,
  deps: OllamaProviderDeps,
): ModelProvider {
  if (config.kind !== "ollama") {
    throw new AmosError("CONFIG_INVALID", `Provider ${id} is not an Ollama provider.`);
  }
  // Defence in depth: the config schema already enforces this (ADR-036).
  const base = new URL(config.baseUrl);
  const rootPath = base.pathname === "/" || base.pathname === "";
  if (
    config.location !== "local" ||
    !isLoopbackHost(base.hostname) ||
    base.username !== "" ||
    base.password !== "" ||
    base.search !== "" ||
    !rootPath
  ) {
    throw new AmosError(
      "CONFIG_INVALID",
      `Provider ${id}: Ollama must be a local loopback server root (ADR-036).`,
    );
  }
  return new OllamaProvider(id, base, deps);
}

class OllamaProvider implements ModelProvider {
  readonly id: string;
  readonly kind = "ollama" as const;
  readonly #base: URL;
  readonly #deps: OllamaProviderDeps;

  constructor(id: string, base: URL, deps: OllamaProviderDeps) {
    this.id = id;
    this.#base = base;
    this.#deps = deps;
  }

  async complete(request: ProviderRequest): Promise<ModelResponse> {
    const started = Date.now();
    let res: HttpResponse;
    try {
      res = await this.#send(request, false);
    } catch (error) {
      throw this.#toFailure(error, request.model, started);
    }
    try {
      if (res.status !== 200) {
        throw this.#fail(kindForStatus(res.status), `Ollama returned HTTP ${res.status}.`, {
          status: res.status,
        });
      }
      const parsed = chatResponseSchema.safeParse(safeJson(await res.text()));
      if (!parsed.success) {
        throw this.#fail("server", "Ollama returned a malformed response.");
      }
      const finishReason = mapFinishReason(parsed.data.done_reason);
      if (finishReason === null) {
        throw this.#fail("server", "Ollama returned an unknown finish reason.");
      }
      const usage = toUsage(parsed.data.prompt_eval_count, parsed.data.eval_count);
      if (usage.origin === "reported" && usage.outputTokens > request.maxOutputTokens) {
        // The server ignored num_predict. Never return over-limit output silently.
        throw this.#fail("server", "Ollama exceeded the requested output limit.");
      }
      this.#log("info", request.model, "complete", started, { usage });
      return {
        providerId: this.id,
        model: request.model,
        text: parsed.data.message.content,
        finishReason,
        usage,
      };
    } catch (error) {
      throw this.#toFailure(error, request.model, started);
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
      yield this.#failureEvent(error, request.model, started); // rethrows cancellation/privacy
      return;
    }
    try {
      if (res.status !== 200) {
        this.#log("warn", request.model, "stream", started, { status: res.status });
        yield errorEvent(kindForStatus(res.status), `Ollama returned HTTP ${res.status}.`);
        return;
      }
      const decoder = new TextDecoder();
      let buffer = "";
      let chunks = 0;
      let streamed = "";
      for await (const bytes of res.chunks()) {
        buffer += decoder.decode(bytes, { stream: true });
        for (;;) {
          const newline = buffer.indexOf("\n");
          if (newline < 0) break;
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          if (line === "") continue;
          const raw = safeJson(line);
          if (raw !== null && typeof raw === "object" && "error" in raw) {
            this.#log("warn", request.model, "stream", started, { outcome: "server_error" });
            yield errorEvent("server", "Ollama reported an error during generation.");
            return;
          }
          const chunk = chunkSchema.safeParse(raw);
          if (!chunk.success) {
            yield errorEvent("server", "Ollama sent malformed stream data.");
            return;
          }
          const piece = chunk.data.message?.content ?? "";
          if (piece !== "") {
            chunks++;
            streamed += piece;
            if (
              chunks > request.maxOutputTokens ||
              withSafetyMargin(estimateTextTokens(streamed)) > request.maxOutputTokens
            ) {
              this.#log("warn", request.model, "stream", started, { outcome: "output_limit_stop" });
              yield { type: "usage", usage: { origin: "unavailable" } };
              yield { type: "done", finishReason: "length" };
              return;
            }
            yield { type: "text_delta", text: piece };
          }
          if (chunk.data.done) {
            const finishReason = mapFinishReason(chunk.data.done_reason);
            if (finishReason === null) {
              yield errorEvent("server", "Ollama returned an unknown finish reason.");
              return;
            }
            const usage = toUsage(chunk.data.prompt_eval_count, chunk.data.eval_count);
            this.#log("info", request.model, "stream", started, { usage });
            yield { type: "usage", usage };
            yield { type: "done", finishReason };
            return;
          }
        }
        if (Buffer.byteLength(buffer) > MAX_LINE_BYTES) {
          yield errorEvent("server", "Ollama sent an oversized stream line.");
          return;
        }
      }
      this.#log("warn", request.model, "stream", started, { outcome: "premature_end" });
      yield errorEvent("network", "The Ollama stream ended before completion.");
    } catch (error) {
      yield this.#failureEvent(error, request.model, started);
    } finally {
      res.close();
    }
  }

  async health(signal: AbortSignal): Promise<HealthStatus> {
    const checkedAt = () => new Date().toISOString();
    let res: HttpResponse;
    try {
      res = await this.#deps.http.request({ url: new URL("/api/version", this.#base), signal });
    } catch (error) {
      if (isAmosError(error) && error.code === "NETWORK_CANCELLED") throw error;
      const cause = isAmosError(error) ? String(error.details["cause"] ?? error.code) : "UNKNOWN";
      return { state: "unavailable", checkedAt: checkedAt(), detail: `not reachable (${cause})` };
    }
    try {
      if (res.status !== 200) {
        return { state: "unavailable", checkedAt: checkedAt(), detail: `HTTP ${res.status}` };
      }
      const parsed = versionSchema.safeParse(safeJson(await res.text()));
      if (!parsed.success || !/^[0-9A-Za-z.+-]+$/.test(parsed.data.version)) {
        return {
          state: "degraded",
          checkedAt: checkedAt(),
          detail: "unexpected response from /api/version",
        };
      }
      return { state: "ok", checkedAt: checkedAt(), detail: `Ollama ${parsed.data.version}` };
    } catch (error) {
      if (isAmosError(error) && error.code === "NETWORK_CANCELLED") throw error;
      return { state: "unavailable", checkedAt: checkedAt(), detail: "health check failed" };
    } finally {
      res.close();
    }
  }

  /** Validate, pass the egress gate, send. Privacy labels decide here; capabilities play no part. */
  #send(request: ProviderRequest, stream: boolean): Promise<HttpResponse> {
    assertValidProviderRequest(request);
    const items = request.messages.map((m) => ({
      label: m.label,
      content: { role: m.role, content: m.content },
    }));
    const clearance = this.#deps.gate.authorizeForProvider(this.id, items, (contents) => ({
      model: request.model,
      messages: contents,
      stream,
      options: { num_predict: request.maxOutputTokens },
    }));
    return this.#deps.http.request({
      url: new URL("/api/chat", this.#base),
      body: clearance,
      signal: request.signal,
    });
  }

  #fail(kind: ProviderErrorKind, message: string, extra: Record<string, unknown> = {}): AmosError {
    return new AmosError("PROVIDER", `${this.id}: ${message}`, {
      details: { kind, providerId: this.id, ...extra },
    });
  }

  /**
   * Map transport failures to provider error kinds. Cancellation, privacy refusals and the
   * env-proxy refusal pass through unchanged — they are not provider failures.
   */
  #toFailure(error: unknown, model: string, started: number): unknown {
    if (!isAmosError(error)) return error;
    if (error.code === "PROVIDER") {
      this.#log("warn", model, "complete", started, { kind: error.details["kind"] });
      return error;
    }
    const kind = transportKind(error);
    if (kind === null) return error;
    this.#log("warn", model, "request", started, { kind });
    return new AmosError("PROVIDER", `${this.id}: ${describeTransport(kind)}`, {
      details: { kind, providerId: this.id },
      cause: error,
    });
  }

  #failureEvent(error: unknown, model: string, started: number): ProviderStreamEvent {
    const mapped = this.#toFailure(error, model, started);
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
    this.#deps.logger?.[level]("ollama provider", {
      component: "provider",
      providerId: this.id,
      model,
      op,
      durationMs: Date.now() - started,
      ...fields,
    });
  }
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

function mapFinishReason(reason: string | undefined): FinishReason | null {
  if (reason === undefined || reason === "stop") return "stop";
  if (reason === "length") return "length";
  return null;
}

/** Both counts present → reported; otherwise unavailable (a partial count is not reported usage). */
function toUsage(input: number | undefined, output: number | undefined): Usage {
  return input !== undefined && output !== undefined
    ? { origin: "reported", inputTokens: input, outputTokens: output }
    : { origin: "unavailable" };
}

function kindForStatus(status: number): ProviderErrorKind {
  if (status === 401 || status === 403) return "auth";
  if (status === 408) return "timeout";
  if (status === 429) return "rate_limited";
  if (status === 503) return "unavailable";
  if (status >= 500) return "server";
  return "invalid_request"; // 400, 404 (e.g. model not pulled), other 4xx
}

function transportKind(error: AmosError): ProviderErrorKind | null {
  if (error.code === "NETWORK_TIMEOUT") return "timeout";
  if (error.code !== "NETWORK") return null;
  const cause = error.details["cause"];
  if (cause === "ENV_PROXY_UNSUPPORTED") return null;
  if (cause === "ECONNREFUSED") return "unavailable";
  return "network";
}

function describeTransport(kind: ProviderErrorKind): string {
  if (kind === "timeout") return "the request to Ollama timed out.";
  if (kind === "unavailable") return "Ollama is not running or not reachable.";
  return "the request to Ollama failed.";
}
