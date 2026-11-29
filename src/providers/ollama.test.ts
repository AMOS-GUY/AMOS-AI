/**
 * M1a phase 2: Ollama provider against a fake Ollama server (loopback, ephemeral port).
 * No real Ollama, model, key or network is used. The fake follows Ollama's documented native API
 * (/api/chat, /api/version) — verified here only against that assumption.
 */
import { getEventListeners } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { validateConfig } from "../config/load.ts";
import type { ProviderConfig } from "../config/schema.ts";
import { EgressGate } from "../core/egress-gate.ts";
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
import { HttpClient } from "../net/http.ts";
import { createOllamaProvider } from "./ollama.ts";

// ---------------------------------------------------------------------------------------------
// Fake Ollama server
// ---------------------------------------------------------------------------------------------

interface Seen {
  method: string;
  url: string;
  contentType: string | undefined;
  body: string;
}
type Handler = (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void;

let server: http.Server | undefined;
let seen: Seen[] = [];

afterEach(async () => {
  if (server) {
    server.closeAllConnections();
    await new Promise<void>((r) => server?.close(() => r()));
    server = undefined;
  }
  delete process.env["NODE_USE_ENV_PROXY"];
});

async function fakeOllama(handler: Handler): Promise<string> {
  seen = [];
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => {
      body += c;
    });
    req.on("end", () => {
      seen.push({
        method: req.method ?? "",
        url: req.url ?? "",
        contentType: req.headers["content-type"],
        body,
      });
      handler(req, res, body);
    });
  });
  await new Promise<void>((r) => server?.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const json = (res: http.ServerResponse, status: number, value: unknown) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(value));
};

const chatOk = (over: Record<string, unknown> = {}) => ({
  model: "qwen2.5:7b",
  created_at: "2026-11-30T00:00:00Z",
  message: { role: "assistant", content: "Hello from the fake." },
  done: true,
  done_reason: "stop",
  total_duration: 1,
  prompt_eval_count: 12,
  eval_count: 5,
  ...over,
});

/** Write NDJSON lines one by one, then optionally end. */
function streamLines(res: http.ServerResponse, lines: string[], end = true) {
  res.writeHead(200, { "content-type": "application/x-ndjson" });
  let i = 0;
  const next = () => {
    if (i < lines.length) {
      res.write(`${lines[i++]}\n`);
      setTimeout(next, 2);
    } else if (end) {
      res.end();
    }
  };
  next();
}

// ---------------------------------------------------------------------------------------------
// Provider setup
// ---------------------------------------------------------------------------------------------

function ollamaConfig(base: string, allowPersonalData = true): ProviderConfig {
  const c = validateConfig(
    {
      providers: {
        local: { kind: "ollama", baseUrl: base, location: "local", privacy: { allowPersonalData } },
      },
    },
    "test",
  );
  const p = c.providers["local"];
  if (!p) throw new Error("config");
  return p;
}

function setup(
  base: string,
  opts: { allowPersonalData?: boolean; headersTimeoutMs?: number } = {},
) {
  const config = ollamaConfig(base, opts.allowPersonalData ?? true);
  const gate = new EgressGate([
    {
      providerId: "local",
      location: "local",
      enabled: true,
      allowPersonalData: opts.allowPersonalData ?? true,
      origin: new URL(config.baseUrl).origin,
    },
  ]);
  const httpClient = new HttpClient({
    timeouts: {
      headersTimeoutMs: opts.headersTimeoutMs ?? 2000,
      idleTimeoutMs: 2000,
      requestTimeoutMs: 5000,
    },
    offline: false,
  });
  const sink = new MemorySink();
  const logger = new Logger({ level: "debug", sinks: [sink] });
  const provider = createOllamaProvider("local", config, { gate, http: httpClient, logger });
  return { provider, sink };
}

const messages: ProviderMessage[] = [
  { role: "system", content: "You are terse.", label: "public" },
  { role: "user", content: "我的笔记: 秘密内容 #1", label: "local_only" },
  { role: "assistant", content: "Noted.", label: "personal" },
  { role: "user", content: "Summarise, please.", label: "local_only" },
];

const request = (over: Partial<ProviderRequest> = {}): ProviderRequest => ({
  model: "qwen2.5:7b",
  messages,
  maxOutputTokens: 1500,
  signal: new AbortController().signal,
  ...over,
});

async function collect(
  provider: ModelProvider,
  req: ProviderRequest,
): Promise<ProviderStreamEvent[]> {
  const events: ProviderStreamEvent[] = [];
  for await (const e of provider.stream?.(req) ?? []) events.push(e);
  return events;
}

async function rejects(p: Promise<unknown>): Promise<AmosError> {
  try {
    await p;
  } catch (error) {
    expect(error).toBeInstanceOf(AmosError);
    return error as AmosError;
  }
  throw new Error("expected a rejection");
}

// ---------------------------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------------------------

describe("provider contract", () => {
  it("has the configured id and the ollama family, and implements complete, stream and health", async () => {
    const base = await fakeOllama((_q, s) => json(s, 200, chatOk()));
    const { provider } = setup(base);
    expect(provider.id).toBe("local");
    expect(provider.kind).toBe("ollama");
    expect(typeof provider.complete).toBe("function");
    expect(typeof provider.stream).toBe("function");
    expect(typeof provider.health).toBe("function");
  });

  it("refuses configurations that are not a local loopback server root (defence in depth)", () => {
    const deps = {
      gate: new EgressGate([]),
      http: new HttpClient({
        timeouts: { headersTimeoutMs: 1000, idleTimeoutMs: 1000, requestTimeoutMs: 1000 },
        offline: false,
      }),
    };
    const good = ollamaConfig("http://127.0.0.1:11434");
    for (const bad of [
      { ...good, location: "cloud" as const },
      { ...good, baseUrl: "https://ollama.example.net" },
      { ...good, baseUrl: "http://127.0.0.1:11434/v1" },
      { ...good, baseUrl: "http://user:pw@127.0.0.1:11434" },
      { ...good, kind: "deepseek" as const },
    ]) {
      expect(() => createOllamaProvider("x", bad, deps)).toThrow(AmosError);
    }
  });
});

describe("request construction", () => {
  it("POSTs exactly {model, messages, stream:false, options.num_predict} to /api/chat, in order, without labels", async () => {
    const base = await fakeOllama((_q, s) => json(s, 200, chatOk()));
    const { provider } = setup(base);
    await provider.complete(request({ maxOutputTokens: 321 }));
    expect(seen).toHaveLength(1);
    expect(seen[0]?.method).toBe("POST");
    expect(seen[0]?.url).toBe("/api/chat");
    expect(seen[0]?.contentType).toBe("application/json");
    expect(JSON.parse(seen[0]?.body ?? "")).toEqual({
      model: "qwen2.5:7b",
      messages: messages.map((m) => ({ role: m.role, content: m.content })),
      stream: false,
      options: { num_predict: 321 },
    });
    expect(seen[0]?.body).not.toContain("local_only");
  });

  it("asks for streaming only on stream()", async () => {
    const base = await fakeOllama((_q, s) =>
      streamLines(s, [JSON.stringify({ done: true, done_reason: "stop" })]),
    );
    const { provider } = setup(base);
    await collect(provider, request());
    expect(JSON.parse(seen[0]?.body ?? "").stream).toBe(true);
  });

  it("rejects malformed requests before any network activity", async () => {
    const base = await fakeOllama((_q, s) => json(s, 200, chatOk()));
    const { provider } = setup(base);
    await rejects(provider.complete(request({ maxOutputTokens: 0 })));
    await rejects(provider.complete(request({ messages: [] })));
    expect(seen).toHaveLength(0);
  });
});

describe("response handling (complete)", () => {
  it("extracts the text and normalises reported usage", async () => {
    const base = await fakeOllama((_q, s) => json(s, 200, chatOk()));
    const { provider } = setup(base);
    expect(await provider.complete(request())).toEqual({
      providerId: "local",
      model: "qwen2.5:7b",
      text: "Hello from the fake.",
      finishReason: "stop",
      usage: { origin: "reported", inputTokens: 12, outputTokens: 5 },
    });
  });

  it("reports usage as unavailable when any count is missing (e.g. a cached prompt)", async () => {
    const base = await fakeOllama((_q, s) =>
      json(s, 200, chatOk({ prompt_eval_count: undefined })),
    );
    const { provider } = setup(base);
    expect((await provider.complete(request())).usage).toEqual({ origin: "unavailable" });
  });

  it("maps done_reason length, and treats a missing done_reason as stop", async () => {
    let reason: string | undefined = "length";
    const base = await fakeOllama((_q, s) => json(s, 200, chatOk({ done_reason: reason })));
    const { provider } = setup(base);
    expect((await provider.complete(request())).finishReason).toBe("length");
    reason = undefined;
    expect((await provider.complete(request())).finishReason).toBe("stop");
  });

  it("rejects malformed or unexpected responses as provider errors", async () => {
    const bodies: unknown[] = [
      "not json",
      { done: true },
      chatOk({ done: false }),
      chatOk({ message: { role: "user", content: "x" } }),
      chatOk({ done_reason: "unload" }),
      chatOk({ eval_count: -1 }),
    ];
    let i = 0;
    const base = await fakeOllama((_q, s) => {
      const b = bodies[i++];
      if (typeof b === "string") {
        s.writeHead(200).end(b);
      } else json(s, 200, b);
    });
    const { provider } = setup(base);
    for (let n = 0; n < bodies.length; n++) {
      const e = await rejects(provider.complete(request()));
      expect(e.code).toBe("PROVIDER");
      expect(e.details["kind"]).toBe("server");
    }
  });

  it("refuses output beyond the requested limit instead of returning it", async () => {
    const base = await fakeOllama((_q, s) => json(s, 200, chatOk({ eval_count: 200 })));
    const { provider } = setup(base);
    const e = await rejects(provider.complete(request({ maxOutputTokens: 100 })));
    expect(e.message).toContain("exceeded the requested output limit");
  });

  it("maps HTTP errors to provider error kinds, makes exactly one attempt, and never echoes server text", async () => {
    const cases: Array<[number, string]> = [
      [400, "invalid_request"],
      [404, "invalid_request"],
      [401, "auth"],
      [429, "rate_limited"],
      [500, "server"],
      [503, "unavailable"],
    ];
    let status = 0;
    const base = await fakeOllama((_q, s, body) => json(s, status, { error: `echo: ${body}` }));
    const { provider } = setup(base);
    for (const [code, kind] of cases) {
      status = code;
      seen = [];
      const e = await rejects(provider.complete(request()));
      expect(e.code).toBe("PROVIDER");
      expect(e.details).toMatchObject({ kind, status: code });
      expect(seen).toHaveLength(1); // no retry
      const all = JSON.stringify({ m: e.message, d: e.details, h: e.hint });
      expect(all).not.toContain("秘密内容");
      expect(all).not.toContain("echo");
    }
  });
});

describe("cancellation, timeouts and cleanup", () => {
  it("does not contact the server when already cancelled", async () => {
    const base = await fakeOllama((_q, s) => json(s, 200, chatOk()));
    const { provider } = setup(base);
    const e = await rejects(provider.complete(request({ signal: AbortSignal.abort() })));
    expect(e.code).toBe("NETWORK_CANCELLED");
    expect(seen).toHaveLength(0);
  });

  it("cancels while waiting for the response", async () => {
    const base = await fakeOllama(() => {
      /* never answer */
    });
    const { provider } = setup(base, { headersTimeoutMs: 5000 });
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 50);
    expect((await rejects(provider.complete(request({ signal: ac.signal })))).code).toBe(
      "NETWORK_CANCELLED",
    );
    expect(getEventListeners(ac.signal, "abort")).toHaveLength(0);
  });

  it("cancels while reading a streamed response (thrown, not reported as a provider failure)", async () => {
    const base = await fakeOllama((_q, s) =>
      streamLines(s, [JSON.stringify({ message: { content: "a" }, done: false })], false),
    );
    const { provider } = setup(base);
    const ac = new AbortController();
    const events: ProviderStreamEvent[] = [];
    const run = (async () => {
      for await (const e of provider.stream?.(request({ signal: ac.signal })) ?? []) {
        events.push(e);
        ac.abort();
      }
    })();
    expect((await rejects(run)).code).toBe("NETWORK_CANCELLED");
    expect(events).toEqual([{ type: "text_delta", text: "a" }]);
  });

  it("reports a timeout as a provider timeout and releases listeners", async () => {
    const base = await fakeOllama(() => {
      /* never answer */
    });
    const { provider } = setup(base, { headersTimeoutMs: 150 });
    const ac = new AbortController();
    const e = await rejects(provider.complete(request({ signal: ac.signal })));
    expect(e.code).toBe("PROVIDER");
    expect(e.details["kind"]).toBe("timeout");
    expect(getEventListeners(ac.signal, "abort")).toHaveLength(0);
  });

  it("reports Ollama not running as unavailable", async () => {
    const base = await fakeOllama((_q, s) => json(s, 200, chatOk()));
    server?.closeAllConnections();
    await new Promise<void>((r) => server?.close(() => r()));
    server = undefined;
    const { provider } = setup(base);
    const e = await rejects(provider.complete(request()));
    expect(e.details["kind"]).toBe("unavailable");
  });
});

describe("streaming", () => {
  const line = (content: string) =>
    JSON.stringify({ message: { role: "assistant", content }, done: false });
  const final = (over: Record<string, unknown> = {}) =>
    JSON.stringify({
      done: true,
      done_reason: "stop",
      prompt_eval_count: 9,
      eval_count: 3,
      ...over,
    });

  it("yields chunks in order, then one usage and one done", async () => {
    const base = await fakeOllama((_q, s) =>
      streamLines(s, [line("Hel"), line("lo"), line(" 世界"), final()]),
    );
    const { provider } = setup(base);
    const events = await collect(provider, request());
    assertValidStreamSequence(events);
    expect(events).toEqual([
      { type: "text_delta", text: "Hel" },
      { type: "text_delta", text: "lo" },
      { type: "text_delta", text: " 世界" },
      { type: "usage", usage: { origin: "reported", inputTokens: 9, outputTokens: 3 } },
      { type: "done", finishReason: "stop" },
    ]);
  });

  it("handles lines split across network chunks", async () => {
    const whole = `${line("abc")}\n${final()}\n`;
    const base = await fakeOllama((_q, s) => {
      s.writeHead(200);
      s.write(whole.slice(0, 7));
      setTimeout(() => s.end(whole.slice(7)), 5);
    });
    const { provider } = setup(base);
    const events = await collect(provider, request());
    assertValidStreamSequence(events);
    expect(events[0]).toEqual({ type: "text_delta", text: "abc" });
  });

  it("reports usage as unavailable when counts are missing", async () => {
    const base = await fakeOllama((_q, s) =>
      streamLines(s, [line("x"), final({ eval_count: undefined })]),
    );
    const { provider } = setup(base);
    const events = await collect(provider, request());
    expect(events).toContainEqual({ type: "usage", usage: { origin: "unavailable" } });
  });

  it.each([
    ["malformed JSON", ["{not json"], "server"],
    ["an error line", [JSON.stringify({ error: "boom 秘密内容" })], "server"],
    ["an unknown finish reason", [final({ done_reason: "weird" })], "server"],
    [
      "premature end",
      [JSON.stringify({ message: { content: "partial" }, done: false })],
      "network",
    ],
  ])("ends with exactly one error event on %s", async (_name, lines, kind) => {
    const base = await fakeOllama((_q, s) => streamLines(s, lines));
    const { provider } = setup(base);
    const events = await collect(provider, request());
    assertValidStreamSequence(events);
    const last = events[events.length - 1];
    expect(last).toMatchObject({ type: "error", kind });
    expect(JSON.stringify(events)).not.toContain("秘密内容");
    expect(events.filter((e) => e.type === "done" || e.type === "error")).toHaveLength(1);
  });

  it("ends with an error event on HTTP failure", async () => {
    const base = await fakeOllama((_q, s) => json(s, 500, { error: "x" }));
    const { provider } = setup(base);
    const events = await collect(provider, request());
    expect(events).toEqual([
      { type: "error", kind: "server", message: "Ollama returned HTTP 500." },
    ]);
  });

  it("rejects an oversized line instead of buffering it", async () => {
    const base = await fakeOllama((_q, s) => {
      s.writeHead(200);
      s.end("x".repeat(1024 * 1024 + 10));
    });
    const { provider } = setup(base);
    const events = await collect(provider, request());
    expect(events).toEqual([
      { type: "error", kind: "server", message: "Ollama sent an oversized stream line." },
    ]);
  });

  it("stops a stream that ignores the output limit and reports finishReason length", async () => {
    const base = await fakeOllama((_q, s) =>
      streamLines(s, [line("a"), line("b"), line("c"), line("d"), final()]),
    );
    const { provider } = setup(base);
    const events = await collect(provider, request({ maxOutputTokens: 2 }));
    assertValidStreamSequence(events);
    expect(events).toEqual([
      { type: "text_delta", text: "a" },
      { type: "text_delta", text: "b" },
      { type: "usage", usage: { origin: "unavailable" } },
      { type: "done", finishReason: "length" },
    ]);
  });
});

describe("health", () => {
  it("is ok with a version from GET /api/version, sending no body", async () => {
    const base = await fakeOllama((_q, s) => json(s, 200, { version: "0.5.7" }));
    const { provider } = setup(base);
    const h = healthStatusSchema.parse(await provider.health(new AbortController().signal));
    expect(h).toMatchObject({ state: "ok", detail: "Ollama 0.5.7" });
    expect(seen[0]).toMatchObject({ method: "GET", url: "/api/version", body: "" });
  });

  it("is unavailable on HTTP errors or when not running, degraded on malformed data", async () => {
    let mode: "500" | "bad" | "badversion" = "500";
    const base = await fakeOllama((_q, s) =>
      mode === "500"
        ? json(s, 500, {})
        : mode === "bad"
          ? s.writeHead(200).end("<html>")
          : json(s, 200, { version: "x y<script>" }),
    );
    const { provider } = setup(base);
    expect((await provider.health(new AbortController().signal)).state).toBe("unavailable");
    mode = "bad";
    expect((await provider.health(new AbortController().signal)).state).toBe("degraded");
    mode = "badversion";
    const h = await provider.health(new AbortController().signal);
    expect(h.state).toBe("degraded");
    expect(h.detail).not.toContain("script");
    server?.closeAllConnections();
    await new Promise<void>((r) => server?.close(() => r()));
    server = undefined;
    expect((await provider.health(new AbortController().signal)).state).toBe("unavailable");
  });

  it("throws on cancellation instead of reporting a health state", async () => {
    const base = await fakeOllama(() => {
      /* never answer */
    });
    const { provider } = setup(base, { headersTimeoutMs: 5000 });
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 30);
    expect((await rejects(provider.health(ac.signal))).code).toBe("NETWORK_CANCELLED");
  });
});

describe("security boundaries", () => {
  it("still refuses everything when Node env-proxy mode is on, without contacting Ollama", async () => {
    const base = await fakeOllama((_q, s) => json(s, 200, chatOk()));
    const { provider } = setup(base);
    process.env["NODE_USE_ENV_PROXY"] = "1";
    const e = await rejects(provider.complete(request()));
    expect(e.code).toBe("NETWORK");
    expect(e.details["cause"]).toBe("ENV_PROXY_UNSUPPORTED");
    expect(seen).toHaveLength(0);
  });

  it("never sends secret data, and needs allowPersonalData for personal/local_only data", async () => {
    const base = await fakeOllama((_q, s) => json(s, 200, chatOk()));
    const secret = await rejects(
      setup(base).provider.complete(
        request({ messages: [{ role: "user", content: "k", label: "secret" }] }),
      ),
    );
    expect(secret.code).toBe("PRIVACY_VIOLATION");
    const strict = setup(base, { allowPersonalData: false }).provider;
    expect((await rejects(strict.complete(request()))).code).toBe("PRIVACY_VIOLATION");
    expect(seen).toHaveLength(0);
    // public data is fine even without personal-data permission
    await strict.complete(
      request({ messages: [{ role: "user", content: "hi", label: "public" }] }),
    );
    expect(seen).toHaveLength(1);
  });

  it("logs metadata only — never prompts or completions", async () => {
    let fail = false;
    const base = await fakeOllama((_q, s) =>
      fail ? json(s, 500, { error: "x" }) : json(s, 200, chatOk()),
    );
    const { provider, sink } = setup(base);
    await provider.complete(request());
    fail = true;
    await rejects(provider.complete(request()));
    const logged = JSON.stringify(sink.records);
    expect(sink.records.length).toBeGreaterThanOrEqual(2);
    for (const text of [...messages.map((m) => m.content), "Hello from the fake."]) {
      expect(logged).not.toContain(text);
    }
  });

  it("makes no fallback: a failure is reported, and nothing else is contacted", async () => {
    const base = await fakeOllama((_q, s) => json(s, 503, {}));
    const { provider } = setup(base);
    const e = await rejects(provider.complete(request()));
    expect(e.details["kind"]).toBe("unavailable");
    expect(seen).toHaveLength(1);
  });
});
