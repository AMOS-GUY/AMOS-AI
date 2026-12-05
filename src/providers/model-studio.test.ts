/**
 * Model Studio-specific behaviour (ADR-039), against a fake server built from the public
 * documentation of Model Studio's OpenAI-compatible mode. Shared behaviour is tested per provider in
 * cloud-providers.test.ts.
 */
import { describe, expect, it } from "vitest";
import {
  chunk,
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
import { createModelStudioProvider, MODEL_STUDIO_DIALECT } from "./model-studio.ts";

async function setup(handler: Parameters<typeof fakeChatServer>[0]) {
  const server = await fakeChatServer(handler);
  const config = validateConfig(
    {
      cloud: { enabled: true },
      providers: {
        qwen: {
          kind: "model-studio",
          baseUrl: `${server.origin}/compatible-mode/v1/`,
          location: "cloud",
          apiKeyEnv: "DASHSCOPE_API_KEY",
          privacy: { allowPersonalData: false },
        },
      },
    },
    "test",
  );
  const redactor = new Redactor();
  const provider = createModelStudioProvider("qwen", config.providers["qwen"] as never, {
    gate: createEgressGate(config, redactor),
    http: new HttpClient({
      timeouts: { headersTimeoutMs: 2_000, idleTimeoutMs: 2_000, requestTimeoutMs: 5_000 },
      offline: false,
    }),
    secrets: new SecretStore(
      new Map([["DASHSCOPE_API_KEY", "fake-dashscope-key-0"]]),
      {},
      redactor,
      true,
    ),
  });
  return { server, provider };
}

const req = (): ProviderRequest => ({
  model: "qwen-plus",
  messages: [{ role: "user", content: "Hi", label: "public" }],
  maxOutputTokens: 1_500,
  signal: new AbortController().signal,
  budget: issueBudgetReservation({
    requestId: "req_test",
    taskId: "task_test",
    providerId: "qwen",
    model: "qwen-plus",
    reservedMicroUsd: 6_000,
  }),
});

async function failure(promise: Promise<unknown>): Promise<AmosError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(AmosError);
    return error as AmosError;
  }
  throw new Error("expected a failure");
}

describe("Model Studio dialect", () => {
  it("turns thinking off on every request, with fixed fields that cannot touch the core ones", () => {
    expect(MODEL_STUDIO_DIALECT.requestExtras).toEqual({ enable_thinking: false });
    expect(Object.isFrozen(MODEL_STUDIO_DIALECT.requestExtras)).toBe(true);
    for (const core of ["model", "messages", "max_tokens", "stream", "stream_options"]) {
      expect(Object.keys(MODEL_STUDIO_DIALECT.requestExtras)).not.toContain(core);
    }
  });

  it.each<[number, string, string]>([
    [400, "data_inspection_failed", "content_filter"],
    [400, "DataInspectionFailed", "content_filter"],
    [400, "Arrearage", "quota"],
    [429, "insufficient_quota", "quota"],
    [400, "InvalidApiKey", "auth"],
    [400, "InvalidParameter", "invalid_request"],
    [429, "Throttling", "rate_limited"],
  ])("maps HTTP %i with code %s to %s", (status, code, kind) => {
    expect(MODEL_STUDIO_DIALECT.errorKind(status, code)).toBe(kind);
  });

  it("reads the error code from the response, never the message", async () => {
    const { provider } = await setup((_q, res) =>
      json(res, 400, {
        error: {
          code: "data_inspection_failed",
          message: "Input data may contain inappropriate content: Hi",
          type: "x",
        },
      }),
    );
    const error = await failure(provider.complete(req()));
    expect(error.details).toMatchObject({ kind: "content_filter", status: 400 });
    expect(error.message).not.toContain("inappropriate");
  });

  it("keeps the compatible-mode path of the baseUrl (with or without a trailing slash)", async () => {
    const { server, provider } = await setup((_q, res) =>
      json(res, 200, { object: "list", data: [] }),
    );
    await provider.health(new AbortController().signal);
    expect(server.seen[0]?.path).toBe("/compatible-mode/v1/models");
  });

  it("reads usage from the final chunk with an empty choices array", async () => {
    const { provider } = await setup((_q, res) =>
      sse(
        res,
        events(
          chunk({ role: "assistant", content: "" }),
          chunk({ content: "你好" }),
          chunk({}, "stop"),
          usageChunk(11, 2),
          "[DONE]",
        ),
      ),
    );
    const out: ProviderStreamEvent[] = [];
    for await (const e of provider.stream?.(req()) ?? []) out.push(e);
    expect(out).toEqual([
      { type: "text_delta", text: "你好" },
      { type: "usage", usage: { origin: "reported", inputTokens: 11, outputTokens: 2 } },
      { type: "done", finishReason: "stop" },
    ]);
  });

  it("counts Qwen thinking text toward the stop but never returns it", async () => {
    const { provider } = await setup((_q, res) =>
      sse(
        res,
        events(
          ...Array.from({ length: 40 }, () => chunk({ reasoning_content: "让我想想" })),
          chunk({ content: "答" }, "stop"),
          "[DONE]",
        ),
      ),
    );
    const out: ProviderStreamEvent[] = [];
    for await (const e of provider.stream?.({ ...req(), maxOutputTokens: 30 }) ?? []) out.push(e);
    expect(out.at(-1)).toEqual({ type: "done", finishReason: "length" });
    expect(JSON.stringify(out)).not.toContain("让我想想");
  });
});
