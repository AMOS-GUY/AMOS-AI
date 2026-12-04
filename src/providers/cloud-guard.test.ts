/**
 * End to end through the budget guard (ADR-038, ADR-039): the real DeepSeek and Model Studio
 * providers, the real egress gate and HttpClient, a real (in-memory) SQLite ledger, and fake
 * provider servers. Proves that every cloud request is reserved before a byte is sent and settled
 * afterwards, whatever happens. No real provider, key or money is involved.
 */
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
import { BudgetGuard, type BudgetPolicy } from "../budget/guard.ts";
import { validateConfig } from "../config/load.ts";
import { createEgressGate } from "../config/providers.ts";
import { SecretStore } from "../config/secrets.ts";
import { AmosError } from "../core/errors.ts";
import type { TaskId } from "../core/ids.ts";
import type { ProviderMessage } from "../core/provider.ts";
import { Logger, MemorySink } from "../logging/logger.ts";
import { Redactor } from "../logging/redact.ts";
import { HttpClient } from "../net/http.ts";
import { createConversation } from "../storage/conversations.ts";
import { migrate } from "../storage/migrate.ts";
import { MIGRATIONS } from "../storage/migrations.ts";
import { openDatabase } from "../storage/sqlite.ts";
import { createTask, getTask, transitionTask } from "../storage/tasks.ts";
import { createDeepSeekProvider } from "./deepseek.ts";
import { createModelStudioProvider } from "./model-studio.ts";

const VARIANTS = [
  { kind: "deepseek" as const, path: "", create: createDeepSeekProvider },
  { kind: "model-studio" as const, path: "/compatible-mode/v1", create: createModelStudioProvider },
];

/** $0.50 in / $2.00 out per million tokens: a 1,500-token reservation is 3,000 µUSD + input. */
const price = { inputMicroUsdPerMTok: 500_000, outputMicroUsdPerMTok: 2_000_000 };

async function setup(
  v: (typeof VARIANTS)[number],
  handler: Handler,
  o: { cloudEnabled?: boolean; priced?: boolean; taskLimit?: number } = {},
) {
  const server = await fakeChatServer(handler);
  const config = validateConfig(
    {
      cloud: { enabled: o.cloudEnabled ?? true },
      providers: {
        cloud: {
          kind: v.kind,
          baseUrl: `${server.origin}${v.path}`,
          location: "cloud",
          apiKeyEnv: "TEST_API_KEY",
          privacy: { allowPersonalData: false },
        },
      },
    },
    "test",
  );
  const redactor = new Redactor();
  const sink = new MemorySink();
  const logger = new Logger({ level: "debug", sinks: [sink], redactor });
  const gate = createEgressGate(config, redactor);
  const provider = v.create("cloud", config.providers["cloud"] as never, {
    gate,
    http: new HttpClient({
      timeouts: { headersTimeoutMs: 2_000, idleTimeoutMs: 2_000, requestTimeoutMs: 5_000 },
      offline: false,
    }),
    secrets: new SecretStore(
      new Map([["TEST_API_KEY", "sk-test-guard-key-0000"]]),
      {},
      redactor,
      true,
    ),
    logger,
  });
  const db = openDatabase(":memory:");
  migrate(db, MIGRATIONS);
  const store = { db, secrets: redactor, now: () => new Date("2026-12-05T10:00:00.000Z") };
  const policy: BudgetPolicy = {
    cloudEnabled: o.cloudEnabled ?? true,
    limits: { task: o.taskLimit ?? 50_000, day: 100_000, month: 2_000_000 },
    prices:
      o.priced === false
        ? []
        : [{ providerId: "cloud", model: "chat", effectiveFrom: "2026-12-01", ...price }],
  };
  const guard = new BudgetGuard({ store, gate, policy, logger });
  const task = (): TaskId => {
    const conversationId = createConversation(store);
    const { taskId } = createTask(store, {
      conversationId,
      userMessage: { content: "hello", label: "public" },
    });
    transitionTask(store, { taskId, to: "running" });
    return taskId;
  };
  const ledger = () =>
    db.prepare("SELECT kind, basis, amount_uusd FROM budget_ledger ORDER BY id").all();
  const requests = () =>
    db
      .prepare(
        "SELECT outcome, error_kind, usage_origin, reserved_uusd, settled_uusd, usage_anomaly FROM model_requests ORDER BY rowid",
      )
      .all() as Record<string, unknown>[];
  return { server, provider, guard, store, task, ledger, requests, sink };
}

const msgs = (label: ProviderMessage["label"] = "public"): ProviderMessage[] => [
  { role: "user", content: "Summarise the plan.", label },
];
const request = (over: { maxOutputTokens?: number; label?: ProviderMessage["label"] } = {}) => ({
  model: "chat",
  messages: msgs(over.label),
  maxOutputTokens: over.maxOutputTokens ?? 1_500,
  signal: new AbortController().signal,
});

async function refusal(promise: Promise<unknown>): Promise<AmosError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(AmosError);
    return error as AmosError;
  }
  throw new Error("expected a refusal");
}

describe.each(VARIANTS)("$kind through the budget guard", (v) => {
  it("reserves before sending and settles the reported cost", async () => {
    const t = await setup(v, (_q, res) =>
      json(res, 200, completion("Done.", "stop", { prompt_tokens: 20, completion_tokens: 100 })),
    );
    await t.guard.complete({ taskId: t.task(), provider: t.provider, request: request() });
    expect(t.server.seen).toHaveLength(1);
    const [row] = t.requests();
    expect(row).toMatchObject({
      outcome: "completed",
      usage_origin: "reported",
      settled_uusd: 210,
    });
    expect(t.ledger()).toEqual([
      { kind: "reserve", basis: null, amount_uusd: row?.["reserved_uusd"] },
      { kind: "settle", basis: "reported", amount_uusd: 210 - Number(row?.["reserved_uusd"]) },
    ]);
  });

  it("books the real cost when the provider ignores max_tokens, and then blocks", async () => {
    const t = await setup(
      v,
      (_q, res) =>
        json(
          res,
          200,
          completion("long", "length", { prompt_tokens: 20, completion_tokens: 3_000 }),
        ),
      { taskLimit: 7_000 },
    );
    const taskId = t.task();
    const error = await refusal(
      t.guard.complete({ taskId, provider: t.provider, request: request() }),
    );
    expect(error.details["kind"]).toBe("server");
    expect(t.requests()).toMatchObject([
      {
        outcome: "failed",
        usage_origin: "reported",
        settled_uusd: 6_010,
        usage_anomaly: "output_over_limit",
      },
    ]);
    expect(t.sink.records.map((r) => r.msg)).toContain(
      "budget overrun: reported cost exceeded the reservation",
    );
    // 6,010 of 7,000 µUSD spent: the next worst-case reservation (≥ 3,000) no longer fits.
    const next = await refusal(
      t.guard.complete({ taskId, provider: t.provider, request: request() }),
    );
    expect(next).toMatchObject({ code: "BUDGET", details: { reason: "budget", scope: "task" } });
    expect(t.server.seen).toHaveLength(1);
  });

  it.each<[string, Handler, string]>([
    [
      "an authentication failure",
      (_q, res) => json(res, 401, { error: { code: "invalid_api_key" } }),
      "auth",
    ],
    ["a server error", (_q, res) => json(res, 500, {}), "server"],
    ["a malformed response", (_q, res) => res.end("<html>"), "server"],
  ])("keeps the full reservation after %s", async (_n, handler, kind) => {
    const t = await setup(v, handler);
    await refusal(t.guard.complete({ taskId: t.task(), provider: t.provider, request: request() }));
    expect(t.requests()).toMatchObject([
      { outcome: "failed", error_kind: kind, usage_origin: "unavailable" },
    ]);
    expect(t.ledger()).toMatchObject([
      { kind: "reserve" },
      { kind: "settle", basis: "unverified", amount_uusd: 0 },
    ]);
  });

  it("settles a stream from its usage chunk", async () => {
    const t = await setup(v, (_q, res) =>
      sse(res, events(chunk({ content: "Hi" }), chunk({}, "stop"), usageChunk(20, 2), "[DONE]")),
    );
    const text: string[] = [];
    for await (const e of t.guard.stream({
      taskId: t.task(),
      provider: t.provider,
      request: request(),
    })) {
      if (e.type === "text_delta") text.push(e.text);
    }
    expect(text.join("")).toBe("Hi");
    expect(t.requests()).toMatchObject([
      { outcome: "completed", usage_origin: "reported", settled_uusd: 14 },
    ]);
  });

  it.each<[string, { cloudEnabled?: boolean; priced?: boolean }, ProviderMessage["label"], string]>(
    [
      ["cloud use is off", { cloudEnabled: false }, "public", "BUDGET"],
      ["no price is configured", { priced: false }, "public", "BUDGET"],
      ["the data is local_only", {}, "local_only", "PRIVACY_VIOLATION"],
      [
        "the data is personal and the provider is not authorised",
        {},
        "personal",
        "PRIVACY_VIOLATION",
      ],
    ],
  )("sends nothing and reserves nothing when %s", async (_n, o, label, code) => {
    const t = await setup(v, (_q, res) => json(res, 200, completion("x")), o);
    const taskId = t.task();
    expect(
      (
        await refusal(
          t.guard.complete({ taskId, provider: t.provider, request: request({ label }) }),
        )
      ).code,
    ).toBe(code);
    expect(t.server.seen).toEqual([]);
    expect(t.ledger()).toEqual([]);
    expect(t.requests()).toEqual([]);
    if (code === "BUDGET") expect(getTask(t.store, taskId)?.status).toBe("failed");
  });
});
