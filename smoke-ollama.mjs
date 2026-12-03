// AMOS AI — Phase 2 real-Ollama smoke test (temporary harness, not part of the repo).
//
// Run from the AMOS repository root on the machine where Ollama is running:
//   node /path/to/smoke-ollama.mjs [--base http://127.0.0.1:11434] [--model qwen2.5:7b]
//
// What it does: builds AMOS's real config, egress gate, shared HttpClient and Ollama provider
// (src/providers/ollama.ts) and drives them. It contains no HTTP code of its own, so every request
// goes through the provider, the gate and the transport exactly as AMOS would send it.
// It contacts only the loopback Ollama (AMOS's config rules refuse anything else), never a cloud
// provider, downloads nothing, writes nothing, and prints only short, harmless test text.
import { getEventListeners } from "node:events";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    base: { type: "string", default: "http://127.0.0.1:11434" },
    model: { type: "string", default: "qwen2.5:7b" },
  },
});
const repo = process.cwd();
const load = (rel) => import(pathToFileURL(path.join(repo, rel)).href);
const { validateConfig } = await load("src/config/load.ts");
const { createEgressGate } = await load("src/config/providers.ts");
const { httpClientFromConfig } = await load("src/net/http.ts");
const { createOllamaProvider } = await load("src/providers/ollama.ts");
const { assertValidStreamSequence, healthStatusSchema, usageSchema } = await load("src/core/provider.ts");

// Real AMOS config validation: kind ollama, local-only, loopback server root (ADR-036).
// Longer headers timeout only because a 7B model on a laptop CPU can take a while to load.
const config = validateConfig(
  {
    network: { headersTimeoutMs: 300_000, idleTimeoutMs: 120_000, requestTimeoutMs: 600_000 },
    providers: {
      local: { kind: "ollama", baseUrl: values.base, location: "local", privacy: { allowPersonalData: true } },
    },
  },
  "smoke-test",
);
const providerConfig = config.providers.local;
const provider = createOllamaProvider("local", providerConfig, {
  gate: createEgressGate(config),
  http: httpClientFromConfig(config),
});

const results = [];
const record = (name, outcome, evidence) => {
  results.push({ name, outcome, evidence });
  console.log(`[${outcome.padEnd(12)}] ${name} — ${JSON.stringify(evidence)}`);
};
const short = (s, n = 60) => (s.length > n ? `${s.slice(0, n)}…` : s);
const msg = (content) => [{ role: "user", content, label: "public" }];
const req = (content, maxOutputTokens, signal = new AbortController().signal) => ({
  model: values.model,
  messages: msg(content),
  maxOutputTokens,
  signal,
});
async function run(name, fn) {
  try {
    await fn();
  } catch (error) {
    record(name, "FAIL", { code: error?.code, kind: error?.details?.kind, message: short(String(error?.message ?? error), 160) });
  }
}

console.log(`AMOS Ollama smoke test — ${new Date().toISOString()}`);
console.log(`node ${process.version} ${process.platform}/${process.arch}; endpoint ${providerConfig.baseUrl}; model ${values.model}`);
console.log(`provider: id=${provider.id} kind=${provider.kind} (AMOS createOllamaProvider)`);

// 1. Health
await run("health", async () => {
  const h = healthStatusSchema.parse(await provider.health(new AbortController().signal));
  record("health", h.state === "ok" ? "PASS" : "FAIL", { state: h.state, detail: h.detail });
});

// 2. Exact-phrase completion
await run("completion (exact phrase)", async () => {
  const r = await provider.complete(req("Reply with exactly: AMOS PROVIDER TEST PASSED", 20));
  usageSchema.parse(r.usage);
  const exact = r.text.trim().replace(/[.!]+$/, "") === "AMOS PROVIDER TEST PASSED";
  record("completion (exact phrase)", exact ? "PASS" : r.text.includes("AMOS PROVIDER TEST PASSED") ? "PASS-CONTAINS" : "MISMATCH", {
    text: short(r.text),
    finishReason: r.finishReason,
    usage: r.usage,
    providerId: r.providerId,
    model: r.model,
  });
});

// 3. Chinese round trip
await run("completion (Chinese)", async () => {
  const r = await provider.complete(req("请用中文回答：本地模型测试成功。", 60));
  const cjk = /[一-鿿]/.test(r.text);
  const corrupted = r.text.includes("�");
  record("completion (Chinese)", cjk && !corrupted ? "PASS" : "FAIL", {
    containsCJK: cjk,
    replacementChars: corrupted,
    mentions成功: r.text.includes("成功"),
    text: short(r.text, 40),
    usage: r.usage,
  });
});

// 4. Output limit (complete): a long task with a 10-token limit
await run("output limit (complete, 10)", async () => {
  try {
    const r = await provider.complete(req("Count from 1 to 200, separated by spaces.", 10));
    const within = r.usage.origin === "reported" ? r.usage.outputTokens <= 10 : null;
    record("output limit (complete, 10)", within === true && r.finishReason === "length" ? "PASS" : within === null ? "INCONCLUSIVE" : "CHECK", {
      finishReason: r.finishReason,
      usage: r.usage,
      textLength: r.text.length,
    });
  } catch (error) {
    // AMOS refuses a response that reports more output than requested.
    if (error?.code === "PROVIDER" && String(error.message).includes("exceeded the requested output limit")) {
      record("output limit (complete, 10)", "OLLAMA-IGNORED", { note: "Ollama reported more output than num_predict; AMOS refused it" });
    } else throw error;
  }
});

// 5. Streaming + output limit (stream, 10)
await run("stream (10-token limit)", async () => {
  const events = [];
  for await (const e of provider.stream(req("Count from 1 to 200, separated by spaces.", 10))) events.push(e);
  assertValidStreamSequence(events);
  const deltas = events.filter((e) => e.type === "text_delta").length;
  const last = events.at(-1);
  const usage = events.find((e) => e.type === "usage")?.usage;
  record("stream (10-token limit)", last?.type === "done" && deltas <= 10 ? "PASS" : "CHECK", {
    deltas,
    terminal: last,
    usage,
  });
});

// 6. Cancellation of a real streamed request after the first chunk
await run("cancellation (stream)", async () => {
  const ac = new AbortController();
  let deltas = 0;
  let thrown;
  try {
    for await (const e of provider.stream(req("Write the numbers from 1 to 500, one per line.", 300, ac.signal))) {
      if (e.type === "text_delta") {
        deltas++;
        ac.abort();
      }
    }
  } catch (error) {
    thrown = error;
  }
  const listeners = getEventListeners(ac.signal, "abort").length;
  record("cancellation (stream)", thrown?.code === "NETWORK_CANCELLED" && listeners === 0 ? "PASS" : "FAIL", {
    thrownCode: thrown?.code ?? null,
    deltasBeforeStop: deltas,
    abortListenersLeft: listeners,
  });
  const h = await provider.health(new AbortController().signal);
  record("health after cancellation", h.state === "ok" ? "PASS" : "FAIL", { state: h.state });
});

const failed = results.filter((r) => ["FAIL", "MISMATCH"].includes(r.outcome));
console.log(`\nSUMMARY: ${results.length} checks, ${failed.length} failed`);
console.log(JSON.stringify({ when: new Date().toISOString(), node: process.version, model: values.model, results }, null, 2));
process.exitCode = failed.length > 0 ? 1 : 0;
