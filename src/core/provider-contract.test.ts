/**
 * M1a phase 1: provider interface contracts (no network; no real provider exists yet).
 *
 * A tiny in-memory provider, defined only here, proves the interface can be implemented and that
 * the contracts (request, complete response, stream sequence, usage, health) are checkable.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { AmosError } from "./errors.ts";
import {
  assertValidProviderRequest,
  assertValidStreamSequence,
  healthStatusSchema,
  type ModelProvider,
  type ModelResponse,
  type ProviderRequest,
  type ProviderStreamEvent,
  usageSchema,
} from "./provider.ts";

const request = (over: Partial<ProviderRequest> = {}): ProviderRequest => ({
  model: "test-model",
  messages: [{ role: "user", content: "hello", label: "public" }],
  maxOutputTokens: 1500,
  signal: new AbortController().signal,
  ...over,
});

/** Test-only provider: echoes the last message. Never touches the network. */
const echoProvider: ModelProvider = {
  id: "echo",
  kind: "ollama",
  async complete(req) {
    assertValidProviderRequest(req);
    const text = req.messages[req.messages.length - 1]?.content ?? "";
    const response: ModelResponse = {
      providerId: "echo",
      model: req.model,
      text,
      finishReason: "stop",
      usage: { origin: "estimated", inputTokens: 1, outputTokens: 1 },
    };
    return response;
  },
  async *stream(req) {
    assertValidProviderRequest(req);
    yield { type: "text_delta", text: "hel" };
    yield { type: "text_delta", text: "lo" };
    yield { type: "usage", usage: { origin: "reported", inputTokens: 3, outputTokens: 2 } };
    yield { type: "done", finishReason: "stop" };
  },
  async health() {
    return { state: "ok", checkedAt: new Date().toISOString() };
  },
};

afterEach(() => vi.restoreAllMocks());

describe("provider interface conformance", () => {
  it("can be implemented without any network access", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const res = await echoProvider.complete(request());
    expect(res).toMatchObject({
      providerId: "echo",
      model: "test-model",
      text: "hello",
      finishReason: "stop",
    });
    expect(usageSchema.parse(res.usage).origin).toBe("estimated");
    const events: ProviderStreamEvent[] = [];
    for await (const e of echoProvider.stream?.(request()) ?? []) events.push(e);
    assertValidStreamSequence(events);
    expect(
      healthStatusSchema.parse(await echoProvider.health(new AbortController().signal)).state,
    ).toBe("ok");
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("request contract", () => {
  it("accepts a well-formed request with an explicit output limit", () => {
    expect(() => assertValidProviderRequest(request())).not.toThrow();
  });

  it("requires an explicit positive integer output limit", () => {
    for (const bad of [0, -1, 1.5, Number.NaN, undefined as unknown as number]) {
      expect(() => assertValidProviderRequest(request({ maxOutputTokens: bad }))).toThrow(
        /maxOutputTokens/,
      );
    }
  });

  it("requires every message to carry a valid privacy label", () => {
    const noLabel = { role: "user", content: "x" } as never;
    expect(() => assertValidProviderRequest(request({ messages: [noLabel] }))).toThrow(AmosError);
    const badLabel = { role: "user", content: "x", label: "PUBLIC" } as never;
    expect(() => assertValidProviderRequest(request({ messages: [badLabel] }))).toThrow(
      /privacy label/i,
    );
  });

  it("rejects empty requests, unknown roles, missing model and missing signal", () => {
    expect(() => assertValidProviderRequest(request({ messages: [] }))).toThrow(
      /at least one message/,
    );
    expect(() =>
      assertValidProviderRequest(
        request({ messages: [{ role: "tool", content: "x", label: "public" } as never] }),
      ),
    ).toThrow(/role/);
    expect(() => assertValidProviderRequest(request({ model: " " }))).toThrow(/model/);
    expect(() => assertValidProviderRequest(request({ signal: {} as AbortSignal }))).toThrow(
      /AbortSignal/,
    );
  });
});

describe("usage semantics", () => {
  it("distinguishes reported, estimated and unavailable usage", () => {
    expect(usageSchema.parse({ origin: "reported", inputTokens: 10, outputTokens: 5 }).origin).toBe(
      "reported",
    );
    expect(
      usageSchema.parse({ origin: "estimated", inputTokens: 10, outputTokens: 5 }).origin,
    ).toBe("estimated");
    expect(usageSchema.parse({ origin: "unavailable" })).toEqual({ origin: "unavailable" });
  });

  it("rejects counts on unavailable usage, missing counts on reported usage, and bad values", () => {
    expect(usageSchema.safeParse({ origin: "unavailable", inputTokens: 1 }).success).toBe(false);
    expect(usageSchema.safeParse({ origin: "reported", inputTokens: 1 }).success).toBe(false);
    expect(
      usageSchema.safeParse({ origin: "reported", inputTokens: -1, outputTokens: 0 }).success,
    ).toBe(false);
    expect(
      usageSchema.safeParse({ origin: "estimated", inputTokens: 1.5, outputTokens: 0 }).success,
    ).toBe(false);
    expect(
      usageSchema.safeParse({ origin: "billed", inputTokens: 1, outputTokens: 1 }).success,
    ).toBe(false);
    expect(usageSchema.safeParse({ inputTokens: 1, outputTokens: 1 }).success).toBe(false);
  });
});

describe("streaming contract", () => {
  const usage = {
    type: "usage",
    usage: { origin: "reported", inputTokens: 1, outputTokens: 1 },
  } as const;
  const done = { type: "done", finishReason: "stop" } as const;
  const delta = { type: "text_delta", text: "a" } as const;
  const error = { type: "error", kind: "timeout", message: "timed out" } as const;

  it("accepts deltas, at most one usage, and a terminal event last", () => {
    expect(() => assertValidStreamSequence([delta, delta, usage, done])).not.toThrow();
    expect(() => assertValidStreamSequence([done])).not.toThrow();
    expect(() => assertValidStreamSequence([delta, error])).not.toThrow();
  });

  it("rejects streams without a terminal event, with events after it, or with two usages", () => {
    expect(() => assertValidStreamSequence([])).toThrow(/no events/);
    expect(() => assertValidStreamSequence([delta])).toThrow(/without a done or error/);
    expect(() => assertValidStreamSequence([done, delta])).toThrow(/must be last/);
    expect(() => assertValidStreamSequence([usage, usage, done])).toThrow(/more than one usage/);
    expect(() =>
      assertValidStreamSequence([{ type: "usage", usage: { origin: "reported" } } as never, done]),
    ).toThrow();
  });
});

describe("health contract", () => {
  it("accepts ok/degraded/unavailable with a UTC timestamp and rejects anything else", () => {
    for (const state of ["ok", "degraded", "unavailable"] as const) {
      expect(healthStatusSchema.parse({ state, checkedAt: "2026-11-30T00:00:00Z" }).state).toBe(
        state,
      );
    }
    expect(
      healthStatusSchema.safeParse({ state: "up", checkedAt: "2026-11-30T00:00:00Z" }).success,
    ).toBe(false);
    expect(healthStatusSchema.safeParse({ state: "ok", checkedAt: "yesterday" }).success).toBe(
      false,
    );
    expect(
      healthStatusSchema.safeParse({ state: "ok", checkedAt: "2026-11-30T00:00:00Z", extra: 1 })
        .success,
    ).toBe(false);
  });
});
