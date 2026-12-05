/**
 * DeepSeek-specific behaviour (ADR-039), against a fake server built from DeepSeek's public
 * documentation. Shared behaviour is tested per provider in cloud-providers.test.ts.
 */
import { describe, expect, it } from "vitest";
import {
  chunk,
  completion,
  events,
  fakeChatServer,
  json,
  sse,
  usageChunk,
} from "../../tests/fake-chat-server.ts";
import { validateConfig } from "../config/load.ts";
import { createEgressGate } from "../config/providers.ts";
import { SecretStore } from "../config/secrets.ts";
import { issueBudgetReservation } from "../core/budget-reservation.ts";
import { AmosError } from "../core/errors.ts";
import type { ProviderRequest, ProviderStreamEvent } from "../core/provider.ts";
import { Redactor } from "../logging/redact.ts";
import { HttpClient } from "../net/http.ts";
import { createDeepSeekProvider, DEEPSEEK_DIALECT } from "./deepseek.ts";

async function setup(handler: Parameters<typeof fakeChatServer>[0]) {
  const server = await fakeChatServer(handler);
  const config = validateConfig(
    {
      cloud: { enabled: true },
      providers: {
        deepseek: {
          kind: "deepseek",
          baseUrl: server.origin,
          location: "cloud",
          apiKeyEnv: "DEEPSEEK_API_KEY",
          privacy: { allowPersonalData: false },
        },
      },
    },
    "test",
  );
  const redactor = new Redactor();
  const provider = createDeepSeekProvider("deepseek", config.providers["deepseek"] as never, {
    gate: createEgressGate(config, redactor),
    http: new HttpClient({
      timeouts: { headersTimeoutMs: 2_000, idleTimeoutMs: 2_000, requestTimeoutMs: 5_000 },
      offline: false,
    }),
    secrets: new SecretStore(
      new Map([["DEEPSEEK_API_KEY", "fake-deepseek-key-000"]]),
      {},
      redactor,
      true,
    ),
  });
  return { server, provider };
}

const req = (model = "deepseek-chat"): ProviderRequest => ({
  model,
  messages: [{ role: "user", content: "Hi", label: "public" }],
  maxOutputTokens: 1_500,
  signal: new AbortController().signal,
  budget: issueBudgetReservation({
    requestId: "req_test",
    taskId: "task_test",
    providerId: "deepseek",
    model,
    reservedMicroUsd: 6_000,
  }),
});

describe("DeepSeek dialect", () => {
  it("turns thinking off on every request, with fixed fields that cannot touch the core ones", () => {
    expect(DEEPSEEK_DIALECT.requestExtras).toEqual({ thinking: { type: "disabled" } });
    expect(Object.isFrozen(DEEPSEEK_DIALECT.requestExtras)).toBe(true);
    for (const core of ["model", "messages", "max_tokens", "stream", "stream_options"]) {
      expect(Object.keys(DEEPSEEK_DIALECT.requestExtras)).not.toContain(core);
    }
  });

  it("maps 402 (insufficient balance) to quota and 422 to invalid_request", () => {
    expect(DEEPSEEK_DIALECT.errorKind(402, undefined)).toBe("quota");
    expect(DEEPSEEK_DIALECT.errorKind(422, undefined)).toBe("invalid_request");
    expect(DEEPSEEK_DIALECT.errorKind(503, undefined)).toBe("unavailable");
  });

  it("treats insufficient_system_resource as an unavailable failure, keeping reported usage", async () => {
    const { provider } = await setup((_q, res) =>
      json(res, 200, completion("cut", "insufficient_system_resource")),
    );
    try {
      await provider.complete(req());
      throw new Error("expected a failure");
    } catch (error) {
      expect(error).toBeInstanceOf(AmosError);
      expect((error as AmosError).details).toMatchObject({
        kind: "unavailable",
        usage: { origin: "reported", inputTokens: 12, outputTokens: 5 },
      });
    }
  });

  it("never returns deepseek-reasoner's reasoning_content", async () => {
    const { provider } = await setup((_q, res) =>
      json(res, 200, {
        ...completion("The answer is 4."),
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              reasoning_content: "2+2... carry...",
              content: "The answer is 4.",
            },
            finish_reason: "stop",
          },
        ],
      }),
    );
    const response = await provider.complete(req("deepseek-reasoner"));
    expect(response.text).toBe("The answer is 4.");
    expect(JSON.stringify(response)).not.toContain("carry");
  });

  it("ignores prompt-cache fields and charges every prompt token (over-charging is the safe side)", async () => {
    const { provider } = await setup((_q, res) =>
      json(
        res,
        200,
        completion("ok", "stop", {
          prompt_tokens: 100,
          completion_tokens: 3,
          prompt_cache_hit_tokens: 90,
          prompt_cache_miss_tokens: 10,
          completion_tokens_details: { reasoning_tokens: 0 },
        }),
      ),
    );
    expect((await provider.complete(req())).usage).toEqual({
      origin: "reported",
      inputTokens: 100,
      outputTokens: 3,
    });
  });

  it("skips keep-alive comments sent while a request is queued", async () => {
    const { provider } = await setup((_q, res) =>
      sse(res, [
        ": keep-alive\n\n",
        ": keep-alive\n\n",
        ...events(chunk({ content: "hi" }, "stop"), usageChunk(3, 1), "[DONE]"),
      ]),
    );
    const out: ProviderStreamEvent[] = [];
    for await (const e of provider.stream?.(req()) ?? []) out.push(e);
    expect(out.map((e) => e.type)).toEqual(["text_delta", "usage", "done"]);
  });

  it("uses the documented paths on the server root", async () => {
    const { server, provider } = await setup((_q, res) =>
      json(res, 200, { object: "list", data: [] }),
    );
    await provider.health(new AbortController().signal);
    expect(server.seen[0]?.path).toBe("/models");
  });
});
