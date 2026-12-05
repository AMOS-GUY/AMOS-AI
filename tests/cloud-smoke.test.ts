/**
 * The phase 6 smoke harness (scripts/cloud-smoke.ts, ADR-040), run end to end in a temporary
 * sandbox against loopback fake servers. No real provider, key or money is involved.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { INVALID_KEY, runSmoke, type SmokeOptions } from "../scripts/cloud-smoke.ts";
import { completion, fakeChatServer, type Handler, json } from "./fake-chat-server.ts";
import { tempDir } from "./helpers.ts";

const KEY = "fake-smoke-key-0123456789abcdef";
const NOW = () => new Date("2026-12-05T10:00:00.000Z");

const VARIANTS = [
  { kind: "deepseek", path: "", keyEnv: "DEEPSEEK_API_KEY" },
  { kind: "model-studio", path: "/compatible-mode/v1", keyEnv: "DASHSCOPE_API_KEY" },
] as const;

function sandbox(
  v: (typeof VARIANTS)[number],
  origin: string,
  o: { cloud?: boolean; key?: boolean; priced?: boolean } = {},
) {
  const root = tempDir();
  const env = {
    AMOS_CONFIG_DIR: path.join(root, "config"),
    AMOS_DATA_DIR: path.join(root, "data"),
    AMOS_STATE_DIR: path.join(root, "state"),
  };
  fs.mkdirSync(env.AMOS_CONFIG_DIR);
  const pricing =
    o.priced === false
      ? "pricing: []\n"
      : `pricing:
  - provider: smoke
    model: chat
    inputUsdPerMillionTokens: "0.30"
    outputUsdPerMillionTokens: "1.20"
    effectiveFrom: "2026-12-05"
`;
  fs.writeFileSync(
    path.join(env.AMOS_CONFIG_DIR, "config.yaml"),
    `cloud:
  enabled: ${o.cloud ?? true}
providers:
  smoke:
    kind: ${v.kind}
    baseUrl: ${origin}${v.path}
    apiKeyEnv: ${v.keyEnv}
    location: cloud
    privacy:
      allowPersonalData: false
${pricing}`,
  );
  if (o.key !== false) {
    fs.writeFileSync(path.join(env.AMOS_CONFIG_DIR, "secrets.env"), `${v.keyEnv}=${KEY}\n`, {
      mode: 0o600,
    });
  }
  const lines: string[] = [];
  const run = (command: SmokeOptions["command"], real = false) =>
    runSmoke({
      command,
      provider: "smoke",
      model: "chat",
      real,
      inputs: { env, platform: process.platform, homeDir: root },
      out: (line) => lines.push(line),
      now: NOW,
    });
  return { env, lines, run, text: () => lines.join("\n") };
}

const ok: Handler = (_q, res) =>
  json(res, 200, completion("OK", "stop", { prompt_tokens: 12, completion_tokens: 1 }));

describe.each(VARIANTS)("cloud smoke harness ($kind)", (v) => {
  it("plan reports readiness without the key's value and without any request", async () => {
    const server = await fakeChatServer(ok);
    const s = sandbox(v, server.origin);
    expect(await s.run("plan")).toBe(0);
    expect(s.text()).toContain(`key ${v.keyEnv}: present (not shown)`);
    expect(s.text()).toContain("cloud.enabled: true");
    expect(s.text()).toMatch(/price: in \$0\.30*\b \/ out \$1\.20* per 1M tokens/);
    expect(s.text()).not.toContain(KEY);
    expect(server.seen).toEqual([]);
  });

  it("plan shows a missing key and a missing price", async () => {
    const server = await fakeChatServer(ok);
    const s = sandbox(v, server.origin, { key: false, priced: false });
    expect(await s.run("plan")).toBe(0);
    expect(s.text()).toContain(`key ${v.keyEnv}: MISSING`);
    expect(s.text()).toContain("price: NONE");
  });

  it("offline-checks proves the refusals and never sends", async () => {
    const server = await fakeChatServer(ok);
    const s = sandbox(v, server.origin, { cloud: false, key: false });
    expect(await s.run("offline-checks")).toBe(0);
    expect(s.text()).toContain("PASS cloud disabled");
    expect(s.text()).toContain("PASS local_only data");
    expect(s.text()).toContain("PASS unpriced model");
    expect(s.text()).toContain("PASS network requests attempted: 0");
    expect(server.seen).toEqual([]);
  });

  it("refuses to send without --real", async () => {
    const server = await fakeChatServer(ok);
    const s = sandbox(v, server.origin);
    expect(await s.run("complete", false)).toBe(2);
    expect(server.seen).toEqual([]);
  });

  it("complete sends one request, settles the reported cost and finds no key in the files", async () => {
    const server = await fakeChatServer(ok);
    const s = sandbox(v, server.origin);
    expect(await s.run("complete", true)).toBe(0);
    expect(server.seen).toHaveLength(1);
    expect(server.seen[0]?.headers["authorization"]).toBe(`Bearer ${KEY}`);
    expect(JSON.parse(server.seen[0]?.body ?? "")).toMatchObject({
      max_tokens: 16,
      messages: [{ role: "user", content: "Reply with exactly one word: OK" }],
    });
    // 12 × 0.30 + 1 × 1.20 per million = 4.8 µUSD → 5 µUSD after rounding up.
    expect(s.text()).toContain('"usage_origin":"reported"');
    expect(s.text()).toContain('"settled_uusd":5');
    expect(s.text()).toMatch(
      /ledger: \[\{"kind":"reserve","basis":null,"amount_uusd":\d+\},\{"kind":"settle","basis":"reported"/,
    );
    expect(s.text()).toContain("API key found in database or logs: no");
    expect(s.text()).not.toContain(KEY);
  });

  it("limit asks for 8 output tokens and records a length stop with reported usage", async () => {
    const server = await fakeChatServer((_q, res) =>
      json(res, 200, completion("1 2 3 4", "length", { prompt_tokens: 14, completion_tokens: 8 })),
    );
    const s = sandbox(v, server.origin);
    expect(await s.run("limit", true)).toBe(0);
    expect(JSON.parse(server.seen[0]?.body ?? "")).toMatchObject({ max_tokens: 8 });
    expect(s.text()).toContain("result: finish=length");
    expect(s.text()).toContain('"reported_output_tokens":8');
    expect(s.text()).not.toContain("output_over_limit");
  });

  it("bad-key sends the invalid key, reports the auth failure and keeps the reservation", async () => {
    const server = await fakeChatServer((q, res) =>
      json(res, q.headers["authorization"] === `Bearer ${KEY}` ? 200 : 401, {
        error: { code: "invalid_api_key" },
      }),
    );
    const s = sandbox(v, server.origin);
    expect(await s.run("bad-key", true)).toBe(0);
    expect(server.seen).toHaveLength(1);
    expect(server.seen[0]?.headers["authorization"]).toBe(`Bearer ${INVALID_KEY}`);
    expect(s.text()).toContain("kind=auth");
    expect(s.text()).toMatch(/"kind":"settle","basis":"unverified","amount_uusd":0/);
  });

  it("the guard still refuses when cloud is disabled, even with --real", async () => {
    const server = await fakeChatServer(ok);
    const s = sandbox(v, server.origin, { cloud: false });
    expect(await s.run("complete", true)).toBe(1);
    expect(s.text()).toContain("cloud_disabled");
    expect(server.seen).toEqual([]);
  });
});
