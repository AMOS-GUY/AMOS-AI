/**
 * M1a phase 5: the DeepSeek and Model Studio providers against fake servers (ADR-039). Every case
 * here runs once per provider. No real provider, key, network or money is involved.
 * Provider-specific behaviour has its own files (deepseek.test.ts, model-studio.test.ts).
 */
import { getEventListeners } from "node:events";
import { describe, expect, it } from "vitest";
import {
  chunk,
  completion,
  events,
  fakeChatServer,
  type Handler,
  json,
  sse,
  usageChunk,
} from "../../tests/fake-chat-server.ts";
import { validateConfig } from "../config/load.ts";
import { createEgressGate } from "../config/providers.ts";
import { SecretStore } from "../config/secrets.ts";
import { type BudgetReservation, issueBudgetReservation } from "../core/budget-reservation.ts";
import { AmosError } from "../core/errors.ts";
import {
  assertValidStreamSequence,
  healthStatusSchema,
  type ModelProvider,
  type ProviderMessage,
  type ProviderRequest,
  type ProviderStreamEvent,
} from "../core/provider.ts";
import { Logger, MemorySink } from "../logging/logger.ts";
import { Redactor } from "../logging/redact.ts";
import { HttpClient } from "../net/http.ts";
import type { ChatProviderDeps } from "./chat-completions.ts";
import { createDeepSeekProvider } from "./deepseek.ts";
import { createModelStudioProvider } from "./model-studio.ts";

const KEY = "fake-key-0123456789abcdef0123456789abcdef";

interface Variant {
  readonly kind: "deepseek" | "model-studio";
  readonly path: string;
  readonly create: typeof createDeepSeekProvider;
  /** The dialect's fixed fields that turn thinking off (ADR-040). */
  readonly extras: Record<string, unknown>;
}

const VARIANTS: Variant[] = [
  {
    kind: "deepseek",
    path: "",
    create: createDeepSeekProvider,
    extras: { thinking: { type: "disabled" } },
  },
  {
    kind: "model-studio",
    path: "/compatible-mode/v1",
    create: createModelStudioProvider,
    extras: { enable_thinking: false },
  },
];

interface SetupOptions {
  readonly cloudEnabled?: boolean;
  readonly allowPersonalData?: boolean;
  readonly key?: string | undefined;
  readonly headersTimeoutMs?: number;
  readonly idleTimeoutMs?: number;
}

function build(v: Variant, origin: string, o: SetupOptions = {}) {
  const config = validateConfig(
    {
      cloud: { enabled: o.cloudEnabled ?? true },
      providers: {
        cloud: {
          kind: v.kind,
          baseUrl: `${origin}${v.path}`,
          location: "cloud",
          apiKeyEnv: "TEST_API_KEY",
          privacy: { allowPersonalData: o.allowPersonalData ?? false },
        },
      },
    },
    "test",
  );
  const redactor = new Redactor();
  const key = "key" in o ? o.key : KEY;
  const secrets = new SecretStore(
    new Map(key === undefined ? [] : [["TEST_API_KEY", key]]),
    {},
    redactor,
    true,
  );
  const sink = new MemorySink();
  const deps: ChatProviderDeps = {
    gate: createEgressGate(config, redactor),
    http: new HttpClient({
      timeouts: {
        headersTimeoutMs: o.headersTimeoutMs ?? 2_000,
        idleTimeoutMs: o.idleTimeoutMs ?? 2_000,
        requestTimeoutMs: 5_000,
      },
      offline: false,
    }),
    secrets,
    logger: new Logger({ level: "debug", sinks: [sink], redactor }),
  };
  const providerConfig = config.providers["cloud"];
  if (providerConfig === undefined) throw new Error("config");
  return { config: providerConfig, deps, sink, redactor };
}

async function setup(v: Variant, handler: Handler, o: SetupOptions = {}) {
  const server = await fakeChatServer(handler);
  const b = build(v, server.origin, o);
  const provider = v.create("cloud", b.config, b.deps);
  return { server, provider, ...b };
}

const token = (providerId = "cloud"): BudgetReservation =>
  issueBudgetReservation({
    requestId: "req_test",
    taskId: "task_test",
    providerId,
    model: "chat",
    reservedMicroUsd: 6_000,
  });

const messages: ProviderMessage[] = [
  { role: "system", content: "You are terse.", label: "public" },
  { role: "user", content: "Say hello.", label: "public" },
];

/** Overrides for a test request; `budget: undefined` removes the reservation. */
type Over = { readonly [K in keyof ProviderRequest]?: ProviderRequest[K] | undefined };

function req(over: Over = {}): ProviderRequest {
  return {
    model: "chat",
    messages,
    maxOutputTokens: 1_500,
    signal: new AbortController().signal,
    budget: token(),
    ...over,
  } as ProviderRequest;
}

async function collect(provider: ModelProvider, request: ProviderRequest) {
  const out: ProviderStreamEvent[] = [];
  if (!provider.stream) throw new Error("no stream");
  for await (const e of provider.stream(request)) out.push(e);
  return out;
}

async function failure(promise: Promise<unknown>): Promise<AmosError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(AmosError);
    return error as AmosError;
  }
  throw new Error("expected a failure");
}

const ok: Handler = (_req, res) => json(res, 200, completion("Hello."));

describe.each(VARIANTS)("$kind provider", (v) => {
  describe("requests", () => {
    it("sends exactly the documented body, with the key only in the Authorization header", async () => {
      const t = await setup(v, ok);
      await t.provider.complete(req());
      expect(t.server.seen).toHaveLength(1);
      const [r] = t.server.seen;
      expect(r?.method).toBe("POST");
      expect(r?.path).toBe(`${v.path}/chat/completions`);
      expect(r?.headers["authorization"]).toBe(`Bearer ${KEY}`);
      expect(r?.headers["content-type"]).toBe("application/json");
      expect(r?.headers["accept"]).toBe("application/json");
      expect(JSON.parse(r?.body ?? "")).toEqual({
        ...v.extras,
        model: "chat",
        messages: [
          { role: "system", content: "You are terse." },
          { role: "user", content: "Say hello." },
        ],
        max_tokens: 1_500,
        stream: false,
      });
      expect(r?.body).not.toContain(KEY);
      expect(r?.body).not.toContain("public"); // labels stay in AMOS
    });

    it("asks for usage in streams", async () => {
      const t = await setup(v, (_q, res) =>
        sse(res, events(chunk({ content: "hi" }, "stop"), usageChunk(3, 1), "[DONE]")),
      );
      await collect(t.provider, req());
      const [r] = t.server.seen;
      expect(r?.headers["accept"]).toBe("text/event-stream");
      expect(JSON.parse(r?.body ?? "")).toMatchObject({
        ...v.extras,
        stream: true,
        stream_options: { include_usage: true },
      });
    });

    it("refuses output above 1,500 tokens before anything is sent (never clamped)", async () => {
      const t = await setup(v, ok);
      expect((await failure(t.provider.complete(req({ maxOutputTokens: 1_501 })))).code).toBe(
        "TOKEN_LIMIT",
      );
      expect(t.server.seen).toEqual([]);
    });
  });

  describe("complete", () => {
    it("returns text, the finish reason and reported usage", async () => {
      const t = await setup(v, ok);
      expect(await t.provider.complete(req())).toEqual({
        providerId: "cloud",
        model: "chat",
        text: "Hello.",
        finishReason: "stop",
        usage: { origin: "reported", inputTokens: 12, outputTokens: 5 },
      });
    });

    it("maps length and content_filter (with no text)", async () => {
      let reply = completion("Partial", "length");
      const t = await setup(v, (_q, res) => json(res, 200, reply));
      expect((await t.provider.complete(req())).finishReason).toBe("length");
      reply = completion(null, "content_filter");
      expect(await t.provider.complete(req())).toMatchObject({
        text: "",
        finishReason: "content_filter",
      });
    });

    it.each<[string, unknown]>([
      ["missing", undefined],
      ["null", null],
      ["negative", { prompt_tokens: -1, completion_tokens: 5 }],
      ["fractional", { prompt_tokens: 1.5, completion_tokens: 5 }],
      ["strings", { prompt_tokens: "12", completion_tokens: "5" }],
      ["input only", { prompt_tokens: 12 }],
    ])("treats %s usage as unavailable, which keeps the reservation", async (_n, usage) => {
      const t = await setup(v, (_q, res) => json(res, 200, completion("Hi", "stop", usage)));
      expect((await t.provider.complete(req())).usage).toEqual({ origin: "unavailable" });
      if (usage !== undefined && usage !== null) {
        expect(t.sink.records.some((r) => r["outcome"] === "usage_unusable")).toBe(true);
      }
    });

    it.each<[string, unknown, string]>([
      ["not JSON", "<html>", "server"],
      ["no choices", { choices: [] }, "server"],
      [
        "two choices",
        { choices: [completion("a")["choices"], completion("b")["choices"]].flat() },
        "server",
      ],
      ["null text on stop", completion(null, "stop"), "server"],
      ["an unknown finish reason", completion("x", "mystery"), "server"],
      ["a tool call (none were offered)", completion("x", "tool_calls"), "invalid_request"],
    ])("fails on %s", async (_n, body, kind) => {
      const t = await setup(v, (_q, res) => {
        if (typeof body === "string") res.end(body);
        else json(res, 200, body);
      });
      const error = await failure(t.provider.complete(req()));
      expect(error).toMatchObject({ code: "PROVIDER", details: { kind } });
    });

    it("fails when the provider exceeds max_tokens, but keeps the reported usage for settlement", async () => {
      const t = await setup(v, (_q, res) =>
        json(res, 200, completion("long", "length", { prompt_tokens: 10, completion_tokens: 50 })),
      );
      const error = await failure(t.provider.complete(req({ maxOutputTokens: 20 })));
      expect(error.message).toMatch(/exceeded the requested output limit/);
      expect(error.details["usage"]).toEqual({
        origin: "reported",
        inputTokens: 10,
        outputTokens: 50,
      });
    });
  });

  describe("HTTP errors", () => {
    it.each<[number, string]>([
      [400, "invalid_request"],
      [401, "auth"],
      [403, "auth"],
      [404, "invalid_request"],
      [408, "timeout"],
      [422, "invalid_request"],
      [429, "rate_limited"],
      [500, "server"],
      [502, "server"],
      [503, "unavailable"],
    ])("maps HTTP %i to %s without repeating the body", async (status, kind) => {
      const t = await setup(v, (_q, res) =>
        json(res, status, {
          error: { message: `echo: Say hello. ${KEY}`, type: "x", code: "some_code" },
        }),
      );
      const error = await failure(t.provider.complete(req()));
      expect(error).toMatchObject({ code: "PROVIDER", details: { kind, status } });
      expect(JSON.stringify({ m: error.message, d: error.details })).not.toMatch(
        /Say hello|fake-key-/,
      );
    });

    it("never puts the provider's error code in a message (a server could echo the key as a code)", async () => {
      const t = await setup(v, (_q, res) => json(res, 400, { error: { code: KEY } }));
      const error = await failure(t.provider.complete(req()));
      expect(JSON.stringify({ m: error.message, d: error.details })).not.toContain(KEY);
      const s = await setup(v, (_q, res) => json(res, 400, { error: { code: KEY } }));
      expect(JSON.stringify(await collect(s.provider, req()))).not.toContain(KEY);
    });

    it("passes on a bounded Retry-After for a later caller, never retrying itself", async () => {
      let retryAfter = "7";
      const t = await setup(v, (_q, res) =>
        json(res, 429, { error: { code: "rate_limit" } }, { "retry-after": retryAfter }),
      );
      expect((await failure(t.provider.complete(req()))).details["retryAfterSeconds"]).toBe(7);
      retryAfter = "99999";
      expect((await failure(t.provider.complete(req()))).details).not.toHaveProperty(
        "retryAfterSeconds",
      );
      expect(t.server.seen).toHaveLength(2); // one request per call: no retries
    });

    it("reports HTTP errors as a stream error event", async () => {
      const t = await setup(v, (_q, res) => json(res, 401, { error: { code: "auth" } }));
      const out = await collect(t.provider, req());
      expect(out).toEqual([{ type: "error", kind: "auth", message: expect.any(String) }]);
    });
  });

  describe("timeouts and cancellation", () => {
    it("maps a headers timeout to a timeout error", async () => {
      const t = await setup(v, () => undefined, { headersTimeoutMs: 100 });
      expect(await failure(t.provider.complete(req()))).toMatchObject({
        code: "PROVIDER",
        details: { kind: "timeout" },
      });
    });

    it("maps a stalled stream to a timeout error event", async () => {
      const t = await setup(v, (_q, res) => sse(res, events(chunk({ content: "a" })), false), {
        idleTimeoutMs: 100,
      });
      const out = await collect(t.provider, req());
      expect(out.at(-1)).toMatchObject({ type: "error", kind: "timeout" });
      assertValidStreamSequence(out);
    });

    it("does not send an already-cancelled request", async () => {
      const t = await setup(v, ok);
      const controller = new AbortController();
      controller.abort();
      expect((await failure(t.provider.complete(req({ signal: controller.signal })))).code).toBe(
        "NETWORK_CANCELLED",
      );
      expect(t.server.seen).toEqual([]);
    });

    it("stops a stream on cancellation and leaves no listeners behind", async () => {
      const t = await setup(v, (_q, res) =>
        sse(res, events(...Array.from({ length: 50 }, () => chunk({ content: "x" })))),
      );
      const controller = new AbortController();
      const stream = t.provider.stream?.(req({ signal: controller.signal }));
      if (!stream) throw new Error("no stream");
      const error = await failure(
        (async () => {
          for await (const _ of stream) controller.abort();
        })(),
      );
      expect(error.code).toBe("NETWORK_CANCELLED");
      expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
    });
  });

  describe("streams", () => {
    it("yields text, then reported usage, then done", async () => {
      const t = await setup(v, (_q, res) =>
        sse(res, [
          ": keep-alive\n\n",
          ...events(chunk({ role: "assistant", content: "" }), chunk({ content: "Hel" })),
          "data: ",
          `${JSON.stringify(chunk({ content: "lo" }))}\r\n\r\n`,
          ...events(chunk({}, "stop"), usageChunk(9, 2), "[DONE]"),
        ]),
      );
      const out = await collect(t.provider, req());
      assertValidStreamSequence(out);
      expect(out).toEqual([
        { type: "text_delta", text: "Hel" },
        { type: "text_delta", text: "lo" },
        { type: "usage", usage: { origin: "reported", inputTokens: 9, outputTokens: 2 } },
        { type: "done", finishReason: "stop" },
      ]);
    });

    it("reports unavailable usage when the stream has none", async () => {
      const t = await setup(v, (_q, res) =>
        sse(res, events(chunk({ content: "hi" }, "stop"), "[DONE]")),
      );
      expect((await collect(t.provider, req())).slice(-2)).toEqual([
        { type: "usage", usage: { origin: "unavailable" } },
        { type: "done", finishReason: "stop" },
      ]);
    });

    it("treats a stream that ends without [DONE] as interrupted, keeping any reported usage", async () => {
      const t = await setup(v, (_q, res) =>
        sse(res, events(chunk({ content: "hi" }, "stop"), usageChunk(9, 2))),
      );
      const out = await collect(t.provider, req());
      assertValidStreamSequence(out);
      expect(out.slice(-2)).toEqual([
        { type: "usage", usage: { origin: "reported", inputTokens: 9, outputTokens: 2 } },
        { type: "error", kind: "network", message: expect.any(String) },
      ]);
    });

    it("reports a connection dropped mid-stream as a network error", async () => {
      const t = await setup(v, (_q, res) => {
        sse(res, events(chunk({ content: "a" })), false);
        setTimeout(() => res.destroy(), 30);
      });
      const out = await collect(t.provider, req());
      assertValidStreamSequence(out);
      expect(out.at(-1)).toMatchObject({ type: "error", kind: "network" });
    });

    it("stops client-side at the conservative estimate; reasoning counts but is never returned", async () => {
      const t = await setup(v, (_q, res) =>
        sse(
          res,
          events(
            ...Array.from({ length: 30 }, () => chunk({ reasoning_content: "thinking hard " })),
            ...Array.from({ length: 30 }, () => chunk({ content: "word " })),
            chunk({}, "stop"),
            "[DONE]",
          ),
        ),
      );
      const out = await collect(t.provider, req({ maxOutputTokens: 20 }));
      assertValidStreamSequence(out);
      expect(out.slice(-2)).toEqual([
        { type: "usage", usage: { origin: "unavailable" } },
        { type: "done", finishReason: "length" },
      ]);
      expect(JSON.stringify(out)).not.toContain("thinking");
      expect(t.sink.records.some((r) => r["outcome"] === "output_limit_stop")).toBe(true);
    });

    it("stops on the estimate of reasoning text alone, even with few chunks", async () => {
      // 3 chunks (far below the chunk-count stop) carrying ~150 tokens of reasoning.
      const t = await setup(v, (_q, res) =>
        sse(
          res,
          events(
            ...Array.from({ length: 3 }, () =>
              chunk({ reasoning_content: "consider every case carefully ".repeat(10) }),
            ),
            chunk({ content: "Short answer." }, "stop"),
            usageChunk(10, 5),
            "[DONE]",
          ),
        ),
      );
      const out = await collect(t.provider, req({ maxOutputTokens: 50 }));
      expect(out).toEqual([
        { type: "usage", usage: { origin: "unavailable" } },
        { type: "done", finishReason: "length" },
      ]);
    });

    it("fails a stream whose reported output exceeds the limit, still reporting usage first", async () => {
      const t = await setup(v, (_q, res) =>
        sse(res, events(chunk({ content: "hi" }, "length"), usageChunk(9, 40), "[DONE]")),
      );
      const out = await collect(t.provider, req({ maxOutputTokens: 20 }));
      assertValidStreamSequence(out);
      expect(out.slice(-2)).toEqual([
        { type: "usage", usage: { origin: "reported", inputTokens: 9, outputTokens: 40 } },
        { type: "error", kind: "server", message: expect.stringMatching(/output limit/) },
      ]);
    });

    it.each<[string, string[], string]>([
      ["an error object", events({ error: { message: "Say hello.", code: "x" } }), "server"],
      ["non-JSON data", events("{not json"), "server"],
      ["two choices", events({ choices: [{ delta: {} }, { delta: {} }] }), "server"],
      ["no finish reason", events(chunk({ content: "a" }), "[DONE]"), "server"],
      ["an unknown finish reason", events(chunk({}, "mystery"), "[DONE]"), "server"],
      ["an oversized line", [`data: ${"x".repeat(1024 * 1024 + 10)}`], "server"],
    ])("fails on %s without repeating provider text", async (_n, pieces, kind) => {
      const t = await setup(v, (_q, res) => sse(res, pieces));
      const out = await collect(t.provider, req());
      assertValidStreamSequence(out);
      expect(out.at(-1)).toMatchObject({ type: "error", kind });
      expect(JSON.stringify(out)).not.toContain("Say hello");
    });
  });

  describe("privacy, budget and secrets (nothing reaches the server)", () => {
    it.each<[string, Over, string]>([
      ["no budget reservation", { budget: undefined }, "BUDGET"],
      ["a reservation for another provider", { budget: token("other") }, "BUDGET"],
      ["a hand-built reservation", { budget: { ...token() } }, "BUDGET"],
      [
        "local_only data",
        { messages: [{ role: "user", content: "diary", label: "local_only" }] },
        "PRIVACY_VIOLATION",
      ],
      [
        "personal data without authorisation",
        { messages: [{ role: "user", content: "my address", label: "personal" }] },
        "PRIVACY_VIOLATION",
      ],
      [
        "unlabelled data",
        { messages: [{ role: "user", content: "x" } as unknown as ProviderMessage] },
        "PRIVACY_VIOLATION",
      ],
      [
        "the API key inside a message",
        { messages: [{ role: "user", content: `my key is ${KEY}`, label: "public" }] },
        "PRIVACY_VIOLATION",
      ],
    ])("refuses %s", async (_n, over, code) => {
      const t = await setup(v, ok);
      expect((await failure(t.provider.complete(req(over)))).code).toBe(code);
      const s = t.provider.stream?.(req(over));
      if (!s) throw new Error("no stream");
      expect(
        (
          await failure(
            (async () => {
              for await (const _ of s) {
                /* drain */
              }
            })(),
          )
        ).code,
      ).toBe(code);
      expect(t.server.seen).toEqual([]);
    });

    it("sends personal data only when the provider is authorised for it", async () => {
      const t = await setup(v, ok, { allowPersonalData: true });
      await t.provider.complete(
        req({ messages: [{ role: "user", content: "my address", label: "personal" }] }),
      );
      expect(t.server.seen).toHaveLength(1);
    });

    it("refuses everything while cloud use is off, and health makes no contact", async () => {
      const t = await setup(v, ok, { cloudEnabled: false });
      expect((await failure(t.provider.complete(req()))).code).toBe("PRIVACY_VIOLATION");
      expect(await t.provider.health(new AbortController().signal)).toMatchObject({
        state: "unavailable",
        detail: "cloud use is turned off",
      });
      expect(t.server.seen).toEqual([]);
    });

    it("refuses a malformed key before the reservation is spent, without echoing it", async () => {
      const t = await setup(v, ok, { key: "bad key\nwith-newline" });
      const budget = token();
      const error = await failure(t.provider.complete(req({ budget })));
      expect(error.code).toBe("CONFIG_INVALID");
      expect(error.message).not.toContain("bad key");
      expect(t.server.seen).toEqual([]);
      // The token was not consumed: a corrected setup could still use it.
      const fixed = await setup(v, ok);
      await fixed.provider.complete(req({ budget }));
      expect(fixed.server.seen).toHaveLength(1);
    });

    it("cannot be built without a key or for the wrong kind or location", async () => {
      const server = await fakeChatServer(ok);
      const b = build(v, server.origin, { key: undefined });
      expect(() => v.create("cloud", b.config, b.deps)).toThrow(/TEST_API_KEY is not set/);
      const other = build(v, server.origin);
      const wrongKind = {
        ...other.config,
        kind: v.kind === "deepseek" ? "model-studio" : "deepseek",
      } as typeof other.config;
      expect(() => v.create("cloud", wrongKind, other.deps)).toThrow(/is not a/);
      const local = { ...other.config, location: "local" } as typeof other.config;
      expect(() => v.create("cloud", local, other.deps)).toThrow(/must be a cloud provider/);
      const noKey = { ...other.config, apiKeyEnv: undefined } as typeof other.config;
      expect(() => v.create("cloud", noKey, other.deps)).toThrow(/apiKeyEnv is required/);
    });

    it("never logs message content or the key", async () => {
      const t = await setup(v, (_q, res) =>
        sse(res, events(chunk({ content: "secret answer" }, "stop"), usageChunk(9, 2), "[DONE]")),
      );
      await collect(t.provider, req());
      await t.provider.complete(req()).catch(() => undefined);
      const logged = JSON.stringify(t.sink.records);
      expect(t.sink.records.length).toBeGreaterThan(0);
      expect(logged).not.toMatch(/Say hello|You are terse|secret answer|fake-key-/);
    });
  });

  describe("health", () => {
    it("lists models with the key, sending no body and no user data", async () => {
      const t = await setup(v, (_q, res) =>
        json(res, 200, { object: "list", data: [{ id: "m" }] }),
      );
      const health = await t.provider.health(new AbortController().signal);
      expect(healthStatusSchema.parse(health)).toMatchObject({ state: "ok" });
      expect(t.server.seen).toEqual([
        expect.objectContaining({ method: "GET", path: `${v.path}/models`, body: "" }),
      ]);
      expect(t.server.seen[0]?.headers["authorization"]).toBe(`Bearer ${KEY}`);
    });

    it.each<[number, unknown, string, string]>([
      [401, {}, "unavailable", "authentication failed"],
      [500, {}, "unavailable", "HTTP 500"],
      [200, { unexpected: true }, "degraded", "unexpected response from /models"],
    ])("reports HTTP %i as %s", async (status, body, state, detail) => {
      const t = await setup(v, (_q, res) => json(res, status, body));
      expect(await t.provider.health(new AbortController().signal)).toMatchObject({
        state,
        detail,
      });
    });
  });
});
