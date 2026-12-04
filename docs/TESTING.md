# Testing

_Last updated: 2026-12-05 (M1a phase 5)_

All tests run locally against loopback fake servers or in-memory/temporary SQLite. **No test
contacts a real model provider, uses a real API key or spends money.** Real-provider runs are
separate, manual and owner-authorised (phase 6; for Ollama, the 2026-12-03 laptop run in
[STATUS.md](STATUS.md)).

## Commands

```sh
npm ci
npm run check                      # typecheck, lint (Biome), tests (Vitest), secret scan, build
node scripts/mutation-check.ts     # optional, slow: proves the key tests can fail
```

`npm run check` is exactly what CI runs on ubuntu-24.04 and windows-latest
(`.github/workflows/`), followed by `node dist/cli/main.js doctor`.

Single areas:

```sh
npx vitest run src/providers       # provider fake-server suites
npx vitest run tests/boundaries.test.ts
node scripts/mutation-check.ts p5-no-client-side-stop   # one or more mutants by id
```

## What runs where

| Suite                                                                   | What it covers                                                                                                                                                           |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `src/**/*.test.ts`                                                      | Unit and integration tests next to the code                                                                                                                              |
| `src/providers/ollama.test.ts`                                          | Ollama against a fake server (ADR-036)                                                                                                                                   |
| `src/providers/cloud-providers.test.ts`                                 | DeepSeek and Model Studio against fake servers, run once per provider: request shape, errors, timeouts, cancellation, streams, usage, limits, privacy, secrets (ADR-039) |
| `src/providers/deepseek.test.ts`, `model-studio.test.ts`, `sse.test.ts` | Provider-specific error and finish-reason tables; SSE parsing                                                                                                            |
| `src/providers/cloud-guard.test.ts`                                     | Cloud providers through the real `BudgetGuard` and SQLite ledger: settlement, overruns, kept reservations, refusals with nothing sent                                    |
| `tests/boundaries.test.ts`                                              | Static rules: only `src/net` does networking, only `src/storage` uses SQLite, no floats for money, only reviewed provider engines call the egress gate                   |
| `tests/budget-concurrency.test.ts`                                      | Reservations from several processes at once                                                                                                                              |
| `tests/scripts.test.ts`                                                 | Secret-scan rules, including "finds nothing in this repository"                                                                                                          |

The cloud fake server is `tests/fake-chat-server.ts`. Its responses are modelled on each provider's
public documentation, so they are **assumptions**, listed in ADR-039 for phase 6 to confirm.

## Skipped tests

POSIX permission tests are skipped on Windows (24 skips on windows-latest, 1 on Ubuntu). A skip on
Ubuntu or the ThinkPad beyond that one is a failure to investigate.

## Mutation checks

`scripts/mutation-check.ts` applies one small source change at a time, runs the relevant test
files, and restores the file. Each mutant must be **killed** (a test fails). The script exits non-zero if any
mutant survives or no longer applies. A mutant marked `equivalent` is one whose survival is
explained in the script. Phase 4 added the budget mutants; phase 5 added 15 `p5-*` mutants
(budget token, key-before-gate, reasoning handling, usage reporting, over-limit settlement, health
opt-in, error sanitising, stream completion, dialect tables).

## ThinkPad (Linux Mint) validation

Only the owner runs this; neither CI nor the dev PC counts as a ThinkPad run.

```sh
cd ~/AmosAI            # wherever the clone lives
git fetch origin
git checkout main
git pull --ff-only
node --version         # expect v24.x
npm ci
npm run check
node scripts/mutation-check.ts   # optional
```

Expected: the same passed/skipped counts as the Ubuntu CI job for that commit (see
[STATUS.md](STATUS.md)).
