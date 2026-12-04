/**
 * D1 regression tests: no cloud request byte leaves without a committed budget reservation
 * (ADR-038). A stand-in for a future cloud provider builds its body through the real egress gate
 * and sends through the real HttpClient to a loopback server that counts what arrives.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { HttpClient } from "../net/http.ts";
import {
  type BudgetReservation,
  issueBudgetReservation,
  revokeBudgetReservation,
} from "./budget-reservation.ts";
import { EgressGate } from "./egress-gate.ts";
import { AmosError } from "./errors.ts";

let server: http.Server | undefined;
let received = 0;

afterEach(async () => {
  if (!server) return;
  server.closeAllConnections();
  await new Promise<void>((resolve) => server?.close(() => resolve()));
  server = undefined;
});

async function serve(): Promise<string> {
  received = 0;
  server = http.createServer((req, res) => {
    received++;
    req.resume();
    req.on("end", () => res.end("{}"));
  });
  await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const httpClient = new HttpClient({
  timeouts: { headersTimeoutMs: 2_000, idleTimeoutMs: 2_000, requestTimeoutMs: 5_000 },
  offline: false,
});

function gateFor(origin: string): EgressGate {
  return new EgressGate([
    {
      providerId: "future-cloud",
      location: "cloud",
      enabled: true,
      allowPersonalData: false,
      origin,
    },
    {
      providerId: "other-cloud",
      location: "cloud",
      enabled: true,
      allowPersonalData: false,
      origin,
    },
    { providerId: "local", location: "local", enabled: true, allowPersonalData: true, origin },
  ]);
}

const token = (providerId: string): BudgetReservation =>
  issueBudgetReservation({
    requestId: "req_test",
    taskId: "task_test",
    providerId,
    model: "m",
    reservedMicroUsd: 6_000,
  });

/** What any provider implementation does: gate, then transport. `budget` is whatever it passes. */
async function send(gate: EgressGate, origin: string, providerId: string, budget: unknown) {
  const clearance = gate.authorizeForProvider(
    providerId,
    [{ label: "public", content: { role: "user", content: "hi" } }],
    (contents) => ({ messages: contents }),
    budget,
  );
  const res = await httpClient.request({
    url: new URL("/v1/chat", origin),
    body: clearance,
    signal: new AbortController().signal,
  });
  await res.text();
}

async function refused(promise: Promise<unknown>): Promise<AmosError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(AmosError);
    return error as AmosError;
  }
  throw new Error("expected the request to be refused");
}

describe("cloud egress requires a genuine, unused reservation for that provider", () => {
  it("sends exactly once with a genuine token", async () => {
    const origin = await serve();
    const gate = gateFor(origin);
    await send(gate, origin, "future-cloud", token("future-cloud"));
    expect(received).toBe(1);
  });

  it.each<[string, () => unknown]>([
    ["no token (a provider that forgets to pass request.budget)", () => undefined],
    ["null", () => null],
    ["a hand-built look-alike", () => ({ ...token("future-cloud") })],
    ["a structured clone of a genuine token", () => structuredClone(token("future-cloud"))],
    ["a token reserved for another provider", () => token("other-cloud")],
    [
      "a revoked token",
      () => {
        const t = token("future-cloud");
        revokeBudgetReservation(t);
        return t;
      },
    ],
  ])("refuses %s, and nothing reaches the server", async (_name, make) => {
    const origin = await serve();
    const gate = gateFor(origin);
    const error = await refused(send(gate, origin, "future-cloud", make()));
    expect(error.code).toBe("BUDGET");
    expect(received).toBe(0);
  });

  it("refuses to reuse a token: a retry needs a new reservation (ADR-029 C3)", async () => {
    const origin = await serve();
    const gate = gateFor(origin);
    const t = token("future-cloud");
    await send(gate, origin, "future-cloud", t);
    expect((await refused(send(gate, origin, "future-cloud", t))).code).toBe("BUDGET");
    expect(received).toBe(1);
  });

  it("does not spend the token when the privacy check refuses first", async () => {
    const origin = await serve();
    const gate = gateFor(origin);
    const t = token("future-cloud");
    expect(() =>
      gate.authorizeForProvider(
        "future-cloud",
        [{ label: "local_only", content: "secret diary" }],
        (c) => c,
        t,
      ),
    ).toThrow(/local_only/);
    await send(gate, origin, "future-cloud", t);
    expect(received).toBe(1);
  });

  it("needs no reservation for a local provider (local models cost nothing)", async () => {
    const origin = await serve();
    await send(gateFor(origin), origin, "local", undefined);
    expect(received).toBe(1);
  });
});
