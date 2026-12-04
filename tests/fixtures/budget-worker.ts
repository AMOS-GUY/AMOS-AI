/**
 * A separate AMOS process for the budget concurrency tests (tests/budget-concurrency.test.ts).
 * Run directly by Node (type stripping). Argument: one JSON object.
 *
 *  - mode "race":  wait until `startAt`, then try one reservation per task; print {"ok": n}.
 *  - mode "crash": reserve once, print {"requestId"}, then exit abruptly without settling.
 *  - mode "hold":  reserve once, print {"requestId"}, then stay alive until killed.
 */
import { Redactor } from "../../src/logging/redact.ts";
import { reserveCloudRequest } from "../../src/storage/model-requests.ts";
import { openDatabase } from "../../src/storage/sqlite.ts";

interface Args {
  readonly mode: "race" | "crash" | "hold";
  readonly db: string;
  readonly now: string;
  readonly tasks: readonly string[];
  readonly startAt?: number;
}

const args = JSON.parse(process.argv[2] ?? "{}") as Args;
const ctx = { db: openDatabase(args.db), secrets: new Redactor(), now: () => new Date(args.now) };
const price = {
  providerId: "deepseek",
  model: "deepseek-chat",
  inputMicroUsdPerMTok: 500_000,
  outputMicroUsdPerMTok: 2_000_000,
  effectiveFrom: "2026-11-01",
};

function reserve(taskId: string) {
  return reserveCloudRequest(ctx, {
    taskId: taskId as never,
    providerId: "deepseek",
    model: "deepseek-chat",
    estimatedInputTokens: 5_000,
    conservativeInputTokens: 6_000,
    maxOutputTokens: 1_500,
    price,
    limits: { task: 50_000, day: 100_000, month: 2_000_000 },
  });
}

if (args.mode === "race") {
  while (Date.now() < (args.startAt ?? 0)) {
    // spin until the shared start time, so the workers really overlap
  }
  let ok = 0;
  for (const taskId of args.tasks) if (reserve(taskId).ok) ok++;
  process.stdout.write(`${JSON.stringify({ ok })}\n`);
} else {
  const result = reserve(args.tasks[0] as string);
  if (!result.ok) throw new Error(`reservation refused: ${result.reason}`);
  process.stdout.write(`${JSON.stringify({ requestId: result.requestId })}\n`);
  if (args.mode === "crash") process.exit(3); // no settlement, no cleanup
  setInterval(() => undefined, 60_000);
}
