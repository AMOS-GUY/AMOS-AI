/**
 * Phase 6 cloud smoke test (ADR-040): one controlled, budgeted request at a time to ONE cloud
 * provider, through the real config, SecretStore, egress gate, HttpClient, BudgetGuard and ledger.
 *
 *   node scripts/cloud-smoke.ts plan           --provider deepseek --model deepseek-flash
 *   node scripts/cloud-smoke.ts offline-checks --provider deepseek --model deepseek-flash
 *   node scripts/cloud-smoke.ts health         --provider deepseek --model deepseek-flash
 *   node scripts/cloud-smoke.ts complete       --provider deepseek --model deepseek-flash --real
 *   node scripts/cloud-smoke.ts limit          --provider deepseek --model deepseek-flash --real
 *   node scripts/cloud-smoke.ts bad-key        --provider deepseek --model deepseek-flash --real
 *
 * - `plan` and `offline-checks` never touch the network (offline-checks uses an HTTP client that
 *   counts and refuses every request, and an in-memory ledger).
 * - `health` sends one GET /models with the key and no user data.
 * - `complete`, `limit` and `bad-key` each send exactly ONE chat request, and only with `--real`.
 *   They need cloud.enabled: true, a dated price for the model, and budget room: the guard refuses
 *   otherwise. No retries, no fallback. The prompt is fixed public text.
 * - The API key is never printed. After a request the script checks that the key does not appear
 *   in the database or log files and prints only yes/no.
 */
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { BudgetGuard, type BudgetPolicy, budgetPolicyFromConfig } from "../src/budget/guard.ts";
import { formatUsd, type MicroUsd } from "../src/budget/money.ts";
import { utcPeriod } from "../src/budget/periods.ts";
import { priceOn, reservationMicroUsd } from "../src/budget/pricing.ts";
import { estimateRequestInput } from "../src/budget/tokens.ts";
import { createEgressGate } from "../src/config/providers.ts";
import type { AmosConfig, ProviderConfig } from "../src/config/schema.ts";
import { SecretStore } from "../src/config/secrets.ts";
import { AmosError, isAmosError } from "../src/core/errors.ts";
import type { TaskId } from "../src/core/ids.ts";
import type { ModelProvider, ProviderMessage } from "../src/core/provider.ts";
import { HttpClient } from "../src/net/http.ts";
import { createDeepSeekProvider } from "../src/providers/deepseek.ts";
import { createModelStudioProvider } from "../src/providers/model-studio.ts";
import {
  createRuntime,
  defaultRuntimeInputs,
  type Runtime,
  type RuntimeInputs,
} from "../src/runtime.ts";
import type { StoreContext } from "../src/storage/context.ts";
import { createConversation } from "../src/storage/conversations.ts";
import { migrate } from "../src/storage/migrate.ts";
import { MIGRATIONS } from "../src/storage/migrations.ts";
import { openDatabase } from "../src/storage/sqlite.ts";
import { openStore } from "../src/storage/store.ts";
import { createTask, getTask, transitionTask } from "../src/storage/tasks.ts";

export const COMMANDS = [
  "plan",
  "offline-checks",
  "health",
  "complete",
  "limit",
  "bad-key",
] as const;
export type Command = (typeof COMMANDS)[number];
const SENDS: ReadonlySet<Command> = new Set(["complete", "limit", "bad-key"]);

/** Fixed public prompts. Nothing personal, nothing from files. */
export const PROMPTS = {
  complete: { text: "Reply with exactly one word: OK", maxOutputTokens: 16 },
  limit: { text: "Count from 1 to 200, separated by spaces.", maxOutputTokens: 8 },
  "bad-key": { text: "Reply with exactly one word: OK", maxOutputTokens: 16 },
} as const;

/** A syntactically valid key that no provider issued (for the auth-failure check). */
export const INVALID_KEY = "amos-invalid-test-key-000000000000";

export interface SmokeOptions {
  readonly command: Command;
  readonly provider: string;
  readonly model: string;
  readonly real: boolean;
  readonly inputs: RuntimeInputs;
  readonly out: (line: string) => void;
  readonly now?: () => Date;
}

export async function runSmoke(o: SmokeOptions): Promise<number> {
  const rt = createRuntime({ ...o.inputs, consoleStream: null });
  const config = rt.loaded.config;
  const providerConfig = config.providers[o.provider];
  if (providerConfig === undefined) {
    o.out(`error: provider "${o.provider}" is not in ${rt.paths.configFile}.`);
    return 2;
  }
  if (providerConfig.kind !== "deepseek" && providerConfig.kind !== "model-studio") {
    o.out(`error: provider "${o.provider}" is ${providerConfig.kind}, not a cloud provider.`);
    return 2;
  }
  const now = o.now ?? (() => new Date());
  const policy = budgetPolicyFromConfig(config);
  describe(o, rt, providerConfig, policy, now());

  if (o.command === "plan") return 0;
  if (o.command === "offline-checks") return offlineChecks(o, config, rt, providerConfig, now);
  if (SENDS.has(o.command) && !o.real) {
    o.out("refused: this command sends a real, billable request. Add --real to confirm.");
    return 2;
  }

  const http = new HttpClient({
    timeouts: {
      headersTimeoutMs: config.network.headersTimeoutMs,
      idleTimeoutMs: config.network.idleTimeoutMs,
      requestTimeoutMs: config.network.requestTimeoutMs,
    },
    offline: config.network.offline,
  });
  const secrets =
    o.command === "bad-key" ? substituteKey(rt, providerConfig, INVALID_KEY) : rt.secrets;
  const provider = build(providerConfig, o.provider, {
    gate: rt.egress,
    http,
    secrets,
    logger: rt.logger,
  });

  if (o.command === "health") {
    const health = await provider.health(AbortSignal.timeout(30_000));
    o.out(`health: ${health.state} (${health.detail ?? ""})`);
    return health.state === "ok" ? 0 : 1;
  }

  const prompt = PROMPTS[o.command as keyof typeof PROMPTS];
  const opened = await openStore({
    file: rt.paths.databaseFile,
    snapshotDir: rt.paths.snapshotDir,
  });
  const store: StoreContext = { db: opened.db, now, secrets: rt.redactor };
  let exit = 1;
  try {
    const guard = new BudgetGuard({ store, gate: rt.egress, policy, logger: rt.logger });
    const taskId = newTask(store, prompt.text);
    o.out(`sending 1 request: task ${taskId}, maxOutputTokens ${prompt.maxOutputTokens}`);
    try {
      const res = await guard.complete({
        taskId,
        provider,
        request: {
          model: o.model,
          messages: [{ role: "user", content: prompt.text, label: "public" }],
          maxOutputTokens: prompt.maxOutputTokens,
          signal: AbortSignal.timeout(config.network.requestTimeoutMs),
        },
      });
      o.out(`result: finish=${res.finishReason} text=${JSON.stringify(res.text.slice(0, 200))}`);
      o.out(`usage: ${JSON.stringify(res.usage)}`);
      finishTask(store, taskId, "completed");
      exit = o.command === "bad-key" ? 1 : 0;
    } catch (error) {
      o.out(`result: ${describeError(error)} ${taskState(store, taskId)}`);
      finishTask(store, taskId, "failed");
      exit = o.command === "bad-key" && isAuthFailure(error) ? 0 : 1;
    }
    report(o, store, taskId, policy, now());
  } finally {
    opened.db.close();
  }
  leakCheck(o, rt, providerConfig);
  return exit;
}

function describe(
  o: SmokeOptions,
  rt: Runtime,
  p: ProviderConfig,
  policy: BudgetPolicy,
  at: Date,
): void {
  const url = new URL(p.baseUrl);
  const keyName = p.apiKeyEnv ?? "(apiKeyEnv not set)";
  const price = priceOn(policy.prices, o.provider, o.model, utcPeriod(at).day);
  const estimate = estimateRequestInput([{ content: PROMPTS.complete.text }]);
  o.out(`command: ${o.command}`);
  o.out(`provider: ${o.provider} (${p.kind}), endpoint ${url.origin}${url.pathname}`);
  o.out(`model: ${o.model}`);
  o.out(`cloud.enabled: ${policy.cloudEnabled}`);
  o.out(`allowPersonalData: ${p.privacy.allowPersonalData}`);
  o.out(
    `key ${keyName}: ${p.apiKeyEnv !== undefined && rt.secrets.has(p.apiKeyEnv) ? "present (not shown)" : "MISSING"}`,
  );
  if (price === undefined) {
    o.out(
      `price: NONE for ${o.provider}/${o.model} on ${at.toISOString().slice(0, 10)} — requests will be refused`,
    );
  } else {
    const reserve = reservationMicroUsd(estimate.conservative, price);
    o.out(
      `price: in ${formatUsd(price.inputMicroUsdPerMTok)} / out ${formatUsd(price.outputMicroUsdPerMTok)} per 1M tokens (from ${price.effectiveFrom}); worst-case reservation ${formatUsd(reserve)}`,
    );
  }
  o.out(
    `limits: task ${formatUsd(policy.limits.task)}, day ${formatUsd(policy.limits.day)}, month ${formatUsd(policy.limits.month)}`,
  );
}

/** Refusals that must happen before anything is sent; uses an in-memory ledger and no network. */
async function offlineChecks(
  o: SmokeOptions,
  config: AmosConfig,
  rt: Runtime,
  p: ProviderConfig,
  now: () => Date,
): Promise<number> {
  let sent = 0;
  const http = {
    request: async () => {
      sent++;
      throw new AmosError("NETWORK", "offline-checks never sends.");
    },
  } as unknown as HttpClient;
  // A placeholder key so the provider can be built even before the real key is added.
  const secrets = substituteKey(rt, p, INVALID_KEY);
  const db = openDatabase(":memory:");
  migrate(db, MIGRATIONS);
  const store: StoreContext = { db, now, secrets: rt.redactor };
  const policy = budgetPolicyFromConfig(config);
  const enabledConfig = { ...config, cloud: { enabled: true } };
  const disabledConfig = { ...config, cloud: { enabled: false } };
  const pricedPolicy = (cloudEnabled: boolean): BudgetPolicy => ({
    ...policy,
    cloudEnabled,
    prices: [
      ...policy.prices,
      {
        providerId: o.provider,
        model: "offline-check",
        inputMicroUsdPerMTok: 1 as MicroUsd,
        outputMicroUsdPerMTok: 1 as MicroUsd,
        effectiveFrom: "2000-01-01",
      },
    ],
  });
  const cases: {
    name: string;
    cfg: AmosConfig;
    pol: BudgetPolicy;
    model: string;
    label: ProviderMessage["label"];
    expect: string;
  }[] = [
    {
      name: "cloud disabled",
      cfg: disabledConfig,
      pol: pricedPolicy(false),
      model: "offline-check",
      label: "public",
      expect: "cloud_disabled",
    },
    {
      name: "local_only data",
      cfg: enabledConfig,
      pol: pricedPolicy(true),
      model: "offline-check",
      label: "local_only",
      expect: "PRIVACY",
    },
    {
      name: "unpriced model",
      cfg: enabledConfig,
      pol: { ...policy, cloudEnabled: true },
      model: "amos-unpriced-model",
      label: "public",
      expect: "price_unknown",
    },
  ];
  let failures = 0;
  try {
    for (const c of cases) {
      const gate = createEgressGate(c.cfg, rt.redactor);
      const provider = build(p, o.provider, { gate, http, secrets });
      const guard = new BudgetGuard({ store, gate, policy: c.pol });
      const taskId = newTask(store, "offline check");
      let outcome = "sent";
      try {
        await guard.complete({
          taskId,
          provider,
          request: {
            model: c.model,
            messages: [{ role: "user", content: "offline check", label: c.label }],
            maxOutputTokens: 16,
            signal: new AbortController().signal,
          },
        });
      } catch (error) {
        outcome = `${describeError(error)} ${taskState(store, taskId)}`;
      }
      const reserved = (
        db.prepare("SELECT COUNT(*) AS n FROM budget_ledger WHERE task_id = ?").get(taskId) as {
          n: number;
        }
      ).n;
      const ok = outcome.includes(c.expect) && reserved === 0;
      if (!ok) failures++;
      o.out(`${ok ? "PASS" : "FAIL"} ${c.name}: ${outcome}; ledger rows ${reserved}`);
    }
  } finally {
    db.close();
  }
  o.out(`${sent === 0 ? "PASS" : "FAIL"} network requests attempted: ${sent}`);
  return failures === 0 && sent === 0 ? 0 : 1;
}

function build(
  p: ProviderConfig,
  id: string,
  deps: Parameters<typeof createDeepSeekProvider>[2],
): ModelProvider {
  return p.kind === "deepseek"
    ? createDeepSeekProvider(id, p, deps)
    : createModelStudioProvider(id, p, deps);
}

/** A SecretStore that answers the provider's key name with `value` (never a real key). */
function substituteKey(rt: Runtime, p: ProviderConfig, value: string): SecretStore {
  const name = p.apiKeyEnv ?? "AMOS_UNSET_KEY";
  return new SecretStore(new Map([[name, value]]), {}, rt.redactor, true);
}

function newTask(store: StoreContext, text: string): TaskId {
  const conversationId = createConversation(store);
  const { taskId } = createTask(store, {
    conversationId,
    userMessage: { content: text, label: "public" },
  });
  transitionTask(store, { taskId, to: "running" });
  return taskId;
}

function finishTask(store: StoreContext, taskId: TaskId, to: "completed" | "failed"): void {
  if (getTask(store, taskId)?.status !== "running") return;
  transitionTask(
    store,
    to === "failed" ? { taskId, to, reason: "smoke_test_failed" } : { taskId, to },
  );
}

function report(
  o: SmokeOptions,
  store: StoreContext,
  taskId: TaskId,
  policy: BudgetPolicy,
  at: Date,
): void {
  const rows = store.db
    .prepare(
      `SELECT id, outcome, error_kind, usage_origin, reported_input_tokens, reported_output_tokens,
              usage_anomaly, estimated_input_tokens, conservative_input_tokens, max_output_tokens,
              price_input_uusd_per_mtok, price_output_uusd_per_mtok, price_effective_from,
              reserved_uusd, settled_uusd, latency_ms
       FROM model_requests WHERE task_id = ?`,
    )
    .all(taskId) as Record<string, unknown>[];
  for (const r of rows) o.out(`model_request: ${JSON.stringify(r)}`);
  const ledger = store.db
    .prepare("SELECT kind, basis, amount_uusd FROM budget_ledger WHERE task_id = ? ORDER BY id")
    .all(taskId);
  o.out(`ledger: ${JSON.stringify(ledger)}`);
  const period = utcPeriod(at);
  const sum = (sql: string, key: string) =>
    (store.db.prepare(sql).get(key) as { s: number }).s as MicroUsd;
  const day = sum(
    "SELECT COALESCE(SUM(amount_uusd), 0) AS s FROM budget_ledger WHERE period_day = ?",
    period.day,
  );
  const month = sum(
    "SELECT COALESCE(SUM(amount_uusd), 0) AS s FROM budget_ledger WHERE period_month = ?",
    period.month,
  );
  o.out(
    `budget: today ${period.day} used ${formatUsd(day)} of ${formatUsd(policy.limits.day)} (left ${formatUsd((policy.limits.day - day) as MicroUsd)}); month ${period.month} used ${formatUsd(month)} of ${formatUsd(policy.limits.month)} (left ${formatUsd((policy.limits.month - month) as MicroUsd)})`,
  );
}

/** Prints only whether the provider's key occurs in the database or log files. */
function leakCheck(o: SmokeOptions, rt: Runtime, p: ProviderConfig): void {
  const key = p.apiKeyEnv === undefined ? undefined : rt.secrets.get(p.apiKeyEnv);
  if (key === undefined) return;
  const needle = Buffer.from(key, "utf8");
  const files = [
    rt.paths.databaseFile,
    `${rt.paths.databaseFile}-wal`,
    `${rt.paths.databaseFile}-journal`,
  ];
  if (fs.existsSync(rt.paths.logDir)) {
    for (const f of fs.readdirSync(rt.paths.logDir)) files.push(path.join(rt.paths.logDir, f));
  }
  let found = false;
  for (const f of files) {
    if (fs.existsSync(f) && fs.statSync(f).isFile() && fs.readFileSync(f).includes(needle))
      found = true;
  }
  o.out(`API key found in database or logs: ${found ? "YES — investigate" : "no"}`);
}

function taskState(store: StoreContext, taskId: TaskId): string {
  const task = getTask(store, taskId);
  return `[task ${task?.status ?? "missing"}${task?.reason ? `: ${task.reason}` : ""}]`;
}

function describeError(error: unknown): string {
  if (!isAmosError(error))
    return `unexpected error ${error instanceof Error ? error.name : typeof error}`;
  const kind = error.details["kind"];
  const reason = error.details["reason"];
  return `${error.code}${typeof kind === "string" ? ` kind=${kind}` : ""}${typeof reason === "string" ? ` reason=${reason}` : ""}: ${error.message}`;
}

function isAuthFailure(error: unknown): boolean {
  return isAmosError(error) && error.code === "PROVIDER" && error.details["kind"] === "auth";
}

async function main(): Promise<void> {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      provider: { type: "string" },
      model: { type: "string" },
      real: { type: "boolean", default: false },
    },
  });
  const command = positionals[0] as Command | undefined;
  if (
    command === undefined ||
    !COMMANDS.includes(command) ||
    values.provider === undefined ||
    values.model === undefined
  ) {
    console.log(
      `usage: node scripts/cloud-smoke.ts <${COMMANDS.join("|")}> --provider <id> --model <name> [--real]`,
    );
    process.exitCode = 2;
    return;
  }
  process.exitCode = await runSmoke({
    command,
    provider: values.provider,
    model: values.model,
    real: values.real,
    inputs: defaultRuntimeInputs(),
    out: (line) => console.log(line),
  });
}

if (import.meta.main) await main();
