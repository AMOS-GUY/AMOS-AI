/**
 * M1a phase 4e: the budget guard's full lifecycle with fake local and cloud providers (ADR-038).
 * The fakes build their bodies through the real egress gate, exactly as real providers must, so
 * these tests also prove the guard's token is what lets a cloud body through.
 */
import { describe, expect, it } from "vitest";
import { EgressGate } from "../core/egress-gate.ts";
import { AmosError } from "../core/errors.ts";
import type { TaskId } from "../core/ids.ts";
import type {
  ModelProvider,
  ModelResponse,
  ProviderMessage,
  ProviderRequest,
  ProviderStreamEvent,
  Usage,
} from "../core/provider.ts";
import { Logger, MemorySink } from "../logging/logger.ts";
import { Redactor } from "../logging/redact.ts";
import type { StoreContext } from "../storage/context.ts";
import { createConversation } from "../storage/conversations.ts";
import { migrate } from "../storage/migrate.ts";
import { MIGRATIONS } from "../storage/migrations.ts";
import { type Database, openDatabase } from "../storage/sqlite.ts";
import { createTask, getTask, listTaskEvents, transitionTask } from "../storage/tasks.ts";
import { BudgetGuard, type BudgetPolicy } from "./guard.ts";
import type { Price } from "./pricing.ts";

const price = (providerId: string): Price => ({
  providerId,
  model: "chat",
  inputMicroUsdPerMTok: 500_000,
  outputMicroUsdPerMTok: 2_000_000,
  effectiveFrom: "2026-11-01",
});
const POLICY: BudgetPolicy = {
  cloudEnabled: true,
  limits: { task: 50_000, day: 100_000, month: 2_000_000 },
  prices: [price("cloud"), price("trusted")],
};

const gate = new EgressGate([
  {
    providerId: "cloud",
    location: "cloud",
    enabled: true,
    allowPersonalData: false,
    origin: "https://c.example",
  },
  {
    providerId: "trusted",
    location: "cloud",
    enabled: true,
    allowPersonalData: true,
    origin: "https://t.example",
  },
  {
    providerId: "local",
    location: "local",
    enabled: true,
    allowPersonalData: true,
    origin: "http://127.0.0.1:11434",
  },
]);

type Script = (request: ProviderRequest) => Promise<ModelResponse>;
type StreamScript = (request: ProviderRequest) => AsyncIterable<ProviderStreamEvent>;

/** A provider that passes the gate like a real one and records how many bodies it got cleared. */
class FakeProvider implements ModelProvider {
  readonly kind = "deepseek" as const;
  cleared = 0;
  readonly id: string;
  readonly script: Script;
  readonly streamScript: StreamScript | undefined;
  constructor(id: string, script: Script, streamScript?: StreamScript) {
    this.id = id;
    this.script = script;
    this.streamScript = streamScript;
  }
  #clear(request: ProviderRequest): void {
    gate.authorizeForProvider(
      this.id,
      request.messages.map((m) => ({ label: m.label, content: m.content })),
      (contents) => ({ model: request.model, contents }),
      request.budget,
    );
    this.cleared++;
  }
  complete(request: ProviderRequest): Promise<ModelResponse> {
    this.#clear(request);
    return this.script(request);
  }
  async *stream(request: ProviderRequest): AsyncGenerator<ProviderStreamEvent> {
    this.#clear(request);
    if (this.streamScript) yield* this.streamScript(request);
  }
  health() {
    return Promise.resolve({ state: "ok" as const, checkedAt: new Date().toISOString() });
  }
}

const respond =
  (usage: Usage): Script =>
  (request) =>
    Promise.resolve({
      providerId: "x",
      model: request.model,
      text: "ok",
      finishReason: "stop",
      usage,
    });
const reported = (inputTokens: number, outputTokens: number): Usage => ({
  origin: "reported",
  inputTokens,
  outputTokens,
});
const fail =
  (error: AmosError): Script =>
  () =>
    Promise.reject(error);

type Ctx = StoreContext & { db: Database };

function setup(policy: BudgetPolicy = POLICY) {
  const db = openDatabase(":memory:");
  migrate(db, MIGRATIONS);
  const store: Ctx = {
    db,
    secrets: new Redactor(),
    now: () => new Date("2026-12-04T10:00:00.000Z"),
  };
  const sink = new MemorySink();
  const guard = new BudgetGuard({
    store,
    gate,
    policy,
    logger: new Logger({ level: "debug", sinks: [sink] }),
  });
  const task = (): TaskId => {
    const conversationId = createConversation(store);
    const { taskId } = createTask(store, {
      conversationId,
      userMessage: { content: "hello", label: "public" },
    });
    transitionTask(store, { taskId, to: "running" });
    return taskId;
  };
  const requests = () =>
    store.db
      .prepare(
        "SELECT location, outcome, error_kind, usage_origin, reserved_uusd, settled_uusd, usage_anomaly FROM model_requests ORDER BY created_at, rowid",
      )
      .all();
  const ledger = () =>
    store.db.prepare("SELECT kind, basis, amount_uusd FROM budget_ledger ORDER BY id").all();
  return { store, guard, sink, task, requests, ledger };
}

const msgs = (content = "Summarise the plan.", label: ProviderMessage["label"] = "public") => [
  { role: "user" as const, content, label },
];
/** A message with no privacy label at all (a default parameter would hide the missing label). */
const UNLABELED = [{ role: "user" as const, content: "x" }] as unknown as ProviderMessage[];
const req = (over: Partial<Omit<ProviderRequest, "budget">> = {}) => ({
  model: "chat",
  messages: msgs(),
  maxOutputTokens: 1_500,
  signal: new AbortController().signal,
  ...over,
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

describe("local requests", () => {
  it("run without the cloud opt-in, a price or any money, and record usage", async () => {
    const t = setup({ ...POLICY, cloudEnabled: false, prices: [] });
    const provider = new FakeProvider("local", respond(reported(12, 30)));
    await t.guard.complete({ taskId: t.task(), provider, request: req() });
    expect(provider.cleared).toBe(1);
    expect(t.requests()).toEqual([
      {
        location: "local",
        outcome: "completed",
        error_kind: null,
        usage_origin: "reported",
        reserved_uusd: null,
        settled_uusd: null,
        usage_anomaly: null,
      },
    ]);
    expect(t.ledger()).toEqual([]);
  });

  it("still enforce privacy labels and the token limits", async () => {
    const t = setup();
    const provider = new FakeProvider("local", respond(reported(1, 1)));
    const unlabeled = UNLABELED;
    expect(
      (
        await refusal(
          t.guard.complete({ taskId: t.task(), provider, request: req({ messages: unlabeled }) }),
        )
      ).code,
    ).toBe("PRIVACY_VIOLATION");
    expect(
      (
        await refusal(
          t.guard.complete({
            taskId: t.task(),
            provider,
            request: req({ maxOutputTokens: 1_501 }),
          }),
        )
      ).code,
    ).toBe("TOKEN_LIMIT");
    expect(provider.cleared).toBe(0);
  });
});

describe("refusals before any money is booked or any byte is sent", () => {
  const cases: [
    string,
    Partial<BudgetPolicy>,
    string,
    ReturnType<typeof req>,
    string,
    string | null,
  ][] = [
    ["cloud opt-in off", { cloudEnabled: false }, "cloud", req(), "BUDGET", "cloud_disabled"],
    ["no price configured", { prices: [] }, "cloud", req(), "BUDGET", "price_unknown"],
    [
      "price only from tomorrow",
      { prices: [{ ...price("cloud"), effectiveFrom: "2026-12-05" }] },
      "cloud",
      req(),
      "BUDGET",
      "price_unknown",
    ],
    ["price for another model", {}, "cloud", req({ model: "reasoner" }), "BUDGET", "price_unknown"],
    [
      "local_only data to cloud",
      {},
      "cloud",
      req({ messages: msgs("diary", "local_only") }),
      "PRIVACY_VIOLATION",
      null,
    ],
    [
      "personal data to an unauthorised cloud",
      {},
      "cloud",
      req({ messages: msgs("my address", "personal") }),
      "PRIVACY_VIOLATION",
      null,
    ],
    ["unlabelled data", {}, "cloud", req({ messages: UNLABELED }), "PRIVACY_VIOLATION", null],
    [
      "output above 1,500 tokens (D2: refused, never clamped)",
      {},
      "cloud",
      req({ maxOutputTokens: 1_501 }),
      "TOKEN_LIMIT",
      "output_too_large",
    ],
    [
      "input over 8,000 tokens with the margin (never truncated)",
      {},
      "cloud",
      req({ messages: msgs("7".repeat(6_700)) }),
      "TOKEN_LIMIT",
      "input_too_large",
    ],
  ];

  it.each(cases)("%s", async (_name, policy, providerId, request, code, reason) => {
    const t = setup({ ...POLICY, ...policy });
    const provider = new FakeProvider(providerId, respond(reported(1, 1)));
    const taskId = t.task();
    expect((await refusal(t.guard.complete({ taskId, provider, request }))).code).toBe(code);
    expect(provider.cleared).toBe(0);
    expect(t.requests()).toEqual([]);
    expect(t.ledger()).toEqual([]);
    if (reason !== null)
      expect(getTask(t.store, taskId)).toMatchObject({ status: "failed", reason });
  });

  it("allows personal data only to a cloud provider authorised for it", async () => {
    const t = setup();
    const provider = new FakeProvider("trusted", respond(reported(10, 10)));
    await t.guard.complete({
      taskId: t.task(),
      provider,
      request: req({ messages: msgs("my address", "personal") }),
    });
    expect(provider.cleared).toBe(1);
  });

  it("refuses a caller-supplied reservation", async () => {
    const t = setup();
    const provider = new FakeProvider("cloud", respond(reported(1, 1)));
    const request = { ...req(), budget: {} } as ReturnType<typeof req>;
    expect(
      (await refusal(t.guard.complete({ taskId: t.task(), provider, request }))).message,
    ).toMatch(/cannot supply/);
    expect(provider.cleared).toBe(0);
  });

  it("records refusals as numbers and names only, never message content", async () => {
    const t = setup();
    const taskId = t.task();
    const provider = new FakeProvider("cloud", respond(reported(1, 1)));
    await refusal(
      t.guard.complete({
        taskId,
        provider,
        request: req({ messages: msgs("SECRET-PLAN ".repeat(2_000)) }),
      }),
    );
    const details = JSON.stringify(listTaskEvents(t.store, taskId).at(-1)?.details);
    expect(details).not.toMatch(/SECRET-PLAN/);
    expect(Object.values(JSON.parse(details) as object).every((v) => typeof v === "number")).toBe(
      true,
    );
  });
});

describe("cloud settlement (T2)", () => {
  it("settles reported usage and releases the rest of the reservation", async () => {
    const t = setup();
    const provider = new FakeProvider("cloud", respond(reported(20, 100)));
    await t.guard.complete({ taskId: t.task(), provider, request: req() });
    const [row] = t.requests() as { reserved_uusd: number; settled_uusd: number }[];
    expect(row).toMatchObject({
      outcome: "completed",
      usage_origin: "reported",
      settled_uusd: 210,
    });
    expect(t.ledger()).toEqual([
      { kind: "reserve", basis: null, amount_uusd: row?.reserved_uusd },
      { kind: "settle", basis: "reported", amount_uusd: 210 - (row?.reserved_uusd ?? 0) },
    ]);
  });

  it.each<[string, Script, string, string | null]>([
    ["no usage reported", respond({ origin: "unavailable" }), "completed", null],
    [
      "only estimated usage",
      respond({ origin: "estimated", inputTokens: 1, outputTokens: 1 }),
      "completed",
      null,
    ],
    [
      "a timeout",
      fail(new AmosError("PROVIDER", "timed out", { details: { kind: "timeout" } })),
      "failed",
      "timeout",
    ],
    [
      "a server error",
      fail(new AmosError("PROVIDER", "500", { details: { kind: "server" } })),
      "failed",
      "server",
    ],
    ["a cancellation", fail(new AmosError("NETWORK_CANCELLED", "cancelled")), "cancelled", null],
    ["an unexpected exception", () => Promise.reject(new Error("boom")), "failed", null],
  ])("keeps the full reservation after %s (P6)", async (_name, script, outcome, errorKind) => {
    const t = setup();
    const provider = new FakeProvider("cloud", script);
    await t.guard.complete({ taskId: t.task(), provider, request: req() }).catch(() => undefined);
    expect(t.requests()).toMatchObject([
      { outcome, error_kind: errorKind, usage_origin: "unavailable", settled_uusd: null },
    ]);
    expect(t.ledger()).toMatchObject([
      { kind: "reserve", basis: null },
      { kind: "settle", basis: "unverified", amount_uusd: 0 },
    ]);
  });

  it("logs an overrun and the next request that no longer fits is refused", async () => {
    const t = setup({ ...POLICY, limits: { task: 3_100, day: 100_000, month: 2_000_000 } });
    const taskId = t.task();
    // Reported output above the requested maximum: charged in full, flagged, logged.
    const provider = new FakeProvider("cloud", respond(reported(20, 1_600)));
    await t.guard.complete({ taskId, provider, request: req() });
    expect(t.requests()).toMatchObject([
      { usage_anomaly: "output_over_limit", settled_uusd: 3_210 },
    ]);
    expect(t.sink.records.map((r) => r.msg)).toEqual(
      expect.arrayContaining([
        "budget overrun: reported cost exceeded the reservation",
        "provider usage looks anomalous",
      ]),
    );
    const next = await refusal(t.guard.complete({ taskId, provider, request: req() }));
    expect(next).toMatchObject({ code: "BUDGET", details: { reason: "budget", scope: "task" } });
    expect(provider.cleared).toBe(1);
  });

  it("gives each request its own reservation; a retry is a new request", async () => {
    const t = setup();
    const taskId = t.task();
    let calls = 0;
    const provider = new FakeProvider("cloud", (r) => {
      calls++;
      return calls === 1
        ? Promise.reject(
            new AmosError("PROVIDER", "rate limited", { details: { kind: "rate_limited" } }),
          )
        : respond(reported(10, 10))(r);
    });
    await refusal(t.guard.complete({ taskId, provider, request: req() }));
    await t.guard.complete({ taskId, provider, request: req() });
    expect(t.ledger()).toHaveLength(4);
    expect(provider.cleared).toBe(2);
  });
});

describe("streams", () => {
  const events = (...e: ProviderStreamEvent[]): StreamScript =>
    async function* () {
      yield* e;
    };

  it("settles reported usage from a complete stream", async () => {
    const t = setup();
    const provider = new FakeProvider(
      "cloud",
      respond(reported(0, 0)),
      events(
        { type: "text_delta", text: "hi" },
        { type: "usage", usage: reported(20, 2) },
        { type: "done", finishReason: "stop" },
      ),
    );
    for await (const _ of t.guard.stream({ taskId: t.task(), provider, request: req() })) {
      // consume
    }
    expect(t.requests()).toMatchObject([
      { outcome: "completed", usage_origin: "reported", settled_uusd: 14 },
    ]);
  });

  it("keeps the reservation when the consumer stops early", async () => {
    const t = setup();
    const provider = new FakeProvider(
      "cloud",
      respond(reported(0, 0)),
      events(
        { type: "text_delta", text: "a" },
        { type: "text_delta", text: "b" },
        { type: "usage", usage: reported(1, 1) },
        { type: "done", finishReason: "stop" },
      ),
    );
    for await (const _ of t.guard.stream({ taskId: t.task(), provider, request: req() })) break;
    expect(t.requests()).toMatchObject([{ outcome: "cancelled", usage_origin: "unavailable" }]);
    expect(t.ledger()).toMatchObject([
      { kind: "reserve" },
      { kind: "settle", basis: "unverified", amount_uusd: 0 },
    ]);
  });

  it("settles an error event that carried usage at the reported cost", async () => {
    const t = setup();
    const provider = new FakeProvider(
      "cloud",
      respond(reported(0, 0)),
      events(
        { type: "text_delta", text: "a" },
        { type: "usage", usage: reported(20, 2) },
        { type: "error", kind: "content_filter", message: "filtered" },
      ),
    );
    for await (const _ of t.guard.stream({ taskId: t.task(), provider, request: req() })) {
      // consume
    }
    expect(t.requests()).toMatchObject([
      {
        outcome: "failed",
        error_kind: "content_filter",
        usage_origin: "reported",
        settled_uusd: 14,
      },
    ]);
  });

  it("keeps the reservation when the stream breaks off without a terminal event", async () => {
    const t = setup();
    const provider = new FakeProvider("cloud", respond(reported(0, 0)), async function* () {
      yield { type: "text_delta", text: "a" } as const;
      throw new AmosError("PROVIDER", "connection reset", { details: { kind: "network" } });
    });
    await refusal(
      (async () => {
        for await (const _ of t.guard.stream({ taskId: t.task(), provider, request: req() })) {
          // consume
        }
      })(),
    );
    expect(t.requests()).toMatchObject([
      { outcome: "failed", error_kind: "network", usage_origin: "unavailable" },
    ]);
  });
});
