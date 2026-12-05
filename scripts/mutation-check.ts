/**
 * Phase 4 mutation checks (ADR-038). Each mutant replaces exact snippets in one source file, runs
 * the tests that should notice, and restores the original bytes in `finally`. A mutant is "killed"
 * when those tests fail. Results are recorded in docs/M1A_IMPLEMENTATION_PLAN.md (phase 4).
 *
 * Usage: node scripts/mutation-check.ts [id-prefix ...]   (development PC only; edits src/ while
 * it runs, so do not edit files at the same time). Exits 1 if any mutant survives unexpectedly.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

interface Mutant {
  readonly id: string;
  readonly file: string;
  readonly find?: string;
  readonly repl?: string;
  readonly multi?: readonly (readonly [string, string])[];
  readonly tests: readonly string[];
  /** A redundant check behind another defence: expected to survive, documented as equivalent. */
  readonly equivalent?: string;
}

const LEDGER = "src/storage/budget-ledger.test.ts";
const GUARD = "src/budget/guard.test.ts";
const PRIM = "src/budget/primitives.test.ts";
const BYPASS = "src/core/budget-reservation.test.ts";
const CONC = "tests/budget-concurrency.test.ts";
const CFG = "src/config/budget-config.test.ts";
// Phase 5 (ADR-039)
const CLOUD = "src/providers/cloud-providers.test.ts";
const CLOUD_GUARD = "src/providers/cloud-guard.test.ts";
const CC = "src/providers/chat-completions.ts";

const M: readonly Mutant[] = [
  {
    id: "remove-task-limit",
    file: "src/storage/model-requests.ts",
    find: 'for (const scope of ["task", "day", "month"] as const)',
    repl: 'for (const scope of ["day", "month"] as const)',
    tests: [LEDGER, GUARD],
  },
  {
    id: "remove-day-limit",
    file: "src/storage/model-requests.ts",
    find: 'for (const scope of ["task", "day", "month"] as const)',
    repl: 'for (const scope of ["task", "month"] as const)',
    tests: [LEDGER, CONC],
  },
  {
    id: "remove-month-limit",
    file: "src/storage/model-requests.ts",
    find: 'for (const scope of ["task", "day", "month"] as const)',
    repl: 'for (const scope of ["task", "day"] as const)',
    tests: [LEDGER],
  },
  {
    id: "round-down",
    file: "src/budget/pricing.ts",
    find: "toSafeMicroUsd(ceilDiv(numerator, 1_000_000n))",
    repl: "toSafeMicroUsd(numerator / 1_000_000n)",
    tests: [PRIM, LEDGER],
  },
  {
    id: "drop-20pct-margin",
    file: "src/budget/tokens.ts",
    find: "return Math.floor((estimate * 6 + 4) / 5);",
    repl: "return estimate;",
    tests: [PRIM, GUARD],
  },
  {
    id: "reserve-requested-output-not-1500",
    file: "src/budget/pricing.ts",
    find: "costMicroUsd(conservativeInputTokens, MAX_OUTPUT_TOKENS_PER_REQUEST, price)",
    repl: "costMicroUsd(conservativeInputTokens, 1, price)",
    tests: [PRIM, LEDGER],
  },
  {
    id: "release-on-timeout",
    file: "src/budget/guard.ts",
    // Targets the line that sets a failed attempt's usage (since phase 5), so the mutant is not
    // overwritten by it.
    find: "usage = reportedUsageOf(error);",
    repl: 'usage = { origin: "reported", inputTokens: 0, outputTokens: 0 };',
    tests: [GUARD],
  },
  {
    id: "allow-duplicate-settlement (code check only)",
    file: "src/storage/model-requests.ts",
    find: 'if (row.state !== "in_flight") {',
    repl: "if (false) {",
    tests: [LEDGER],
    equivalent:
      "the compare-and-set UPDATE (AND state = 'in_flight') refuses the second settlement with the same error",
  },
  {
    id: "allow-duplicate-settlement (code + CAS)",
    file: "src/storage/model-requests.ts",
    multi: [
      ['if (row.state !== "in_flight") {', "if (false) {"],
      [
        "WHERE id = ? AND state = 'in_flight' AND owner_session = ?",
        "WHERE id = ? AND owner_session = ?",
      ],
    ],
    tests: [LEDGER],
  },
  {
    id: "remove-UNIQUE(request_id,kind) (hash pin also removed)",
    file: "src/storage/migrations.ts",
    multi: [
      ["  UNIQUE (request_id, kind),\n", ""],
      ['    sha256: "73957ac32feb8b912bf09460d40253774c8ba1231019c354b63cea236833649c",\n', ""],
    ],
    tests: [LEDGER],
  },
  {
    id: "remove-UNIQUE(request_id,kind) (hash pin kept)",
    file: "src/storage/migrations.ts",
    find: "  UNIQUE (request_id, kind),\n",
    repl: "",
    tests: [LEDGER],
  },
  {
    id: "local-time-periods",
    file: "src/budget/periods.ts",
    find: "return { at, day: at.slice(0, 10), month: at.slice(0, 7) };",
    repl: "const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString(); return { at, day: local.slice(0, 10), month: local.slice(0, 7) };",
    tests: [PRIM],
  },
  {
    id: "skip-cloud-opt-in (guard)",
    file: "src/budget/guard.ts",
    find: "if (!policy.cloudEnabled) {",
    repl: "if (false) {",
    tests: [GUARD],
  },
  {
    id: "skip-cloud-opt-in (provider registry)",
    file: "src/config/providers.ts",
    find: 'p.enabled && (p.location === "local" || config.cloud.enabled)',
    repl: "p.enabled",
    tests: ["src/config/security-config.test.ts"],
  },
  {
    id: "skip-price-model-match",
    file: "src/budget/pricing.ts",
    find: "if (p.providerId !== providerId || p.model !== model) continue;",
    repl: "if (p.providerId !== providerId) continue;",
    tests: [PRIM, GUARD],
  },
  {
    id: "skip-price-effective-date",
    file: "src/budget/pricing.ts",
    find: 'if (p.effectiveFrom > day) continue; // "YYYY-MM-DD" strings compare in date order',
    repl: "",
    tests: [PRIM, GUARD],
  },
  {
    id: "local-request-treated-as-cloud (guard)",
    file: "src/budget/guard.ts",
    find: 'if (location === "local") {',
    repl: "if (false) {",
    tests: [GUARD],
  },
  {
    id: "local-ledger-charge (storage)",
    file: "src/storage/model-requests.ts",
    find: "insertRequest(ctx, id, { ...input, taskId }, utcPeriod(ctx.now()).at, null);",
    repl: "insertRequest(ctx, id, { ...input, taskId }, utcPeriod(ctx.now()).at, null); ctx.db.prepare(\"INSERT INTO budget_ledger (request_id, task_id, period_day, period_month, at, kind, amount_uusd) VALUES (?, ?, substr(?, 1, 10), substr(?, 1, 7), ?, 'reserve', 1)\").run(id, taskId, utcPeriod(ctx.now()).at, utcPeriod(ctx.now()).at, utcPeriod(ctx.now()).at);",
    tests: [LEDGER, GUARD],
  },
  {
    id: "bypass-reservation-boundary",
    file: "src/core/egress-gate.ts",
    find: 'if (policy.location === "cloud") consumeBudgetReservation(budget, policy.providerId);',
    repl: "",
    tests: [BYPASS, GUARD],
  },
  {
    id: "allow-output-above-1500",
    file: "src/core/provider.ts",
    find: "if (request.maxOutputTokens > MAX_OUTPUT_TOKENS_PER_REQUEST) {",
    repl: "if (false) {",
    tests: [GUARD, "src/core/provider.test.ts"],
  },
  {
    id: "recover-live-process-request",
    file: "src/storage/recovery.ts",
    find: "if (request.ownerSession === owner.sessionId || isAlive(request.ownerPid)) {",
    repl: "if (request.ownerSession === owner.sessionId) {",
    tests: [LEDGER, CONC],
  },
  {
    id: "skip-clock-check",
    file: "src/storage/model-requests.ts",
    find: "if (newest !== null && Date.parse(newest) - now.getTime() > CLOCK_TOLERANCE_MS) {",
    repl: "if (false) {",
    tests: [LEDGER],
  },
  {
    id: "raise-ceiling-in-config",
    file: "src/core/limits.ts",
    find: "  day: 100_000,",
    repl: "  day: 200_000,",
    tests: [CFG],
  },
  // ---- Phase 5: cloud providers (ADR-039) ----
  {
    id: "p5-drop-budget-token-at-gate",
    file: CC,
    find: "      request.budget,\n    );",
    repl: "    );",
    tests: [CLOUD, CLOUD_GUARD],
  },
  {
    id: "p5-read-key-after-gate",
    file: CC,
    multi: [
      ["    const key = this.#key();\n    const items", "    const items"],
      [
        "    return this.#deps.http.request({\n      url: this.#chatUrl,",
        "    const key = this.#key();\n    return this.#deps.http.request({\n      url: this.#chatUrl,",
      ],
    ],
    tests: [CLOUD],
  },
  {
    id: "p5-reasoning-not-counted-toward-stop",
    file: CC,
    find: "generated += reasoning + piece;",
    repl: "generated += piece;",
    tests: [CLOUD, "src/providers/model-studio.test.ts"],
  },
  {
    id: "p5-reasoning-returned-as-text",
    file: CC,
    find: 'if (piece !== "") yield { type: "text_delta", text: piece };',
    repl: 'if (piece !== "" || reasoning !== "") yield { type: "text_delta", text: reasoning + piece };',
    tests: [CLOUD],
  },
  {
    id: "p5-partial-usage-as-reported",
    file: CC,
    find: "z.object({ prompt_tokens: count, completion_tokens: count })",
    repl: "z.object({ prompt_tokens: count, completion_tokens: count.default(0) })",
    tests: [CLOUD],
  },
  {
    id: "p5-over-limit-output-returned",
    file: CC,
    find: 'if (usage.origin === "reported" && usage.outputTokens > request.maxOutputTokens) {\n        // The provider ignored max_tokens.',
    repl: "if (false) {\n        // The provider ignored max_tokens.",
    tests: [CLOUD, CLOUD_GUARD],
  },
  {
    id: "p5-over-limit-error-drops-usage",
    file: CC,
    find: 'throw this.#fail("server", "exceeded the requested output limit.", usageDetail(usage));',
    repl: 'throw this.#fail("server", "exceeded the requested output limit.");',
    tests: [CLOUD, CLOUD_GUARD],
  },
  {
    id: "p5-guard-ignores-error-usage",
    file: "src/budget/guard.ts",
    find: "      usage = reportedUsageOf(error);\n",
    repl: "",
    tests: [CLOUD_GUARD],
  },
  {
    id: "p5-health-contacts-while-cloud-off",
    file: CC,
    find: "if (this.#deps.gate.policy(this.id)?.enabled !== true) {",
    repl: "if (false) {",
    tests: [CLOUD],
  },
  {
    id: "p5-error-includes-provider-code",
    file: CC,
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the snippet is source text, not a template
    find: "return this.#fail(kind, `returned HTTP ${res.status} (${kind}).`, {",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the snippet is source text, not a template
    repl: "return this.#fail(kind, `returned HTTP ${res.status} (${kind}) ${code ?? ''}.`, {",
    tests: [CLOUD],
  },
  {
    id: "p5-end-without-done-accepted",
    file: CC,
    find: "      if (!done) {\n",
    repl: "      if (false) {\n",
    tests: [CLOUD],
  },
  {
    id: "p5-no-stream-usage-request",
    file: CC,
    find: "...(stream ? { stream_options: { include_usage: true } } : {}),",
    repl: "",
    tests: [CLOUD],
  },
  {
    id: "p5-no-client-side-stop",
    file: CC,
    find: "            chunks > request.maxOutputTokens ||\n            withSafetyMargin(estimateTextTokens(generated)) > request.maxOutputTokens",
    repl: "            false",
    tests: [CLOUD],
  },
  {
    id: "p5-deepseek-402-not-quota",
    file: "src/providers/deepseek.ts",
    find: 'if (status === 402) return "quota";',
    repl: "",
    tests: ["src/providers/deepseek.test.ts"],
  },
  {
    id: "p5-model-studio-content-filter-code-ignored",
    file: "src/providers/model-studio.ts",
    find: 'if (CONTENT_FILTER_CODES.has(code)) return "content_filter";',
    repl: "",
    tests: ["src/providers/model-studio.test.ts"],
  },
  // Phase 6 (ADR-040): thinking is turned off on every request, and the harness stays safe.
  {
    id: "p6-engine-drops-request-extras",
    file: CC,
    find: "        ...this.#dialect.requestExtras,\n",
    repl: "",
    tests: [CLOUD],
  },
  {
    id: "p6-extras-override-core-fields",
    file: CC,
    find: "        ...this.#dialect.requestExtras,\n        model: request.model,\n        messages: contents,\n        max_tokens: request.maxOutputTokens,\n",
    repl: "        model: request.model,\n        messages: contents,\n        max_tokens: request.maxOutputTokens,\n        ...this.#dialect.requestExtras,\n        ...{ max_tokens: 4096 },\n",
    tests: [CLOUD],
  },
  {
    id: "p6-deepseek-thinking-left-on",
    file: "src/providers/deepseek.ts",
    find: 'thinking: Object.freeze({ type: "disabled" })',
    repl: 'thinking: Object.freeze({ type: "enabled" })',
    tests: [CLOUD, "src/providers/deepseek.test.ts"],
  },
  {
    id: "p6-model-studio-thinking-left-default",
    file: "src/providers/model-studio.ts",
    find: "requestExtras: Object.freeze({ enable_thinking: false })",
    repl: "requestExtras: Object.freeze({})",
    tests: [CLOUD, "src/providers/model-studio.test.ts"],
  },
  {
    id: "p6-smoke-sends-without-real-flag",
    file: "scripts/cloud-smoke.ts",
    find: "if (SENDS.has(o.command) && !o.real) {",
    repl: "if (false) {",
    tests: ["tests/cloud-smoke.test.ts"],
  },
  {
    id: "p6-smoke-bad-key-sends-the-real-key",
    file: "scripts/cloud-smoke.ts",
    find: 'o.command === "bad-key" ? substituteKey(rt, providerConfig, INVALID_KEY) : rt.secrets;',
    repl: "rt.secrets;",
    tests: ["tests/cloud-smoke.test.ts"],
  },
];

const VITEST = path.join("node_modules", "vitest", "vitest.mjs");
const only = process.argv.slice(2);
let unexpected = 0;
for (const m of M) {
  if (only.length > 0 && !only.some((o) => m.id.startsWith(o))) continue;
  const original = fs.readFileSync(m.file, "utf8");
  let mutated = original;
  let applied = true;
  for (const [find, repl] of m.multi ?? [[m.find ?? "", m.repl ?? ""]]) {
    const i = mutated.indexOf(find);
    if (find === "" || i < 0) applied = false;
    else mutated = mutated.slice(0, i) + repl + mutated.slice(i + find.length);
  }
  if (!applied) {
    unexpected++;
    console.log(`NOT APPLIED  ${m.id} (snippet not found)`);
    continue;
  }
  try {
    fs.writeFileSync(m.file, mutated);
    const r = spawnSync(process.execPath, [VITEST, "run", ...m.tests], {
      encoding: "utf8",
      timeout: 300_000,
    });
    const summary = (`${r.stdout}`.match(/Tests\s+[^\n]+/) ?? ["(no summary)"])[0].trim();
    const killed = r.status !== 0;
    const status = killed ? "killed" : m.equivalent ? "equivalent" : "SURVIVED";
    if (!killed && !m.equivalent) unexpected++;
    console.log(
      `${status.padEnd(12)} ${m.id}: ${summary}${!killed && m.equivalent ? ` (${m.equivalent})` : ""}`,
    );
  } finally {
    fs.writeFileSync(m.file, original);
  }
}
process.exit(unexpected === 0 ? 0 : 1);
