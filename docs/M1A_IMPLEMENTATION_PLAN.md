# M1a implementation plan (blueprint, 2026-11-29)

**Status (2026-12-04): phases 1–3 complete. Phase 2 was fake-server verified and then verified
against a real Ollama on the Linux laptop. Phase 3 (storage, `5e11cab`) passed on Windows, in CI
(run 47134344846) and on the ThinkPad; results in [STATUS.md](STATUS.md). Phases 4–10 not started.** Each phase needs your
authorisation before it begins. Governing decisions are in [DECISIONS.md](DECISIONS.md) (ADR-001,
ADR-022–035), and the gate is [M1_LAUNCH_GATE.md](M1_LAUNCH_GATE.md).

This plan is based on the repository as it is at `6c1999d`. Paths marked _(new)_ do not exist
yet; names follow ARCHITECTURE §4. Where the design is not yet decided, the plan says **open
(implementation-level)** instead of inventing an answer.

## Ground rules for every phase

- **Tests first or alongside:** `npm run check` must pass on Windows. Each phase ends with a pushed
  commit whose Ubuntu CI run passes. Linux-only behaviour counts as verified only by CI or by a
  laptop run, never by Windows.
- **No real provider calls** except in phase 6, and only after you explicitly authorise it.
- **Unchanged guarantees:**
  - nothing bypasses `EgressGate.authorizeForProvider` → `HttpClient` (boundary test);
  - nothing weakens private storage (ADR-019, ADR-031), the env-proxy refusal (ADR-020) or the
    privacy defaults (ADR-028);
  - no dependency is added without a separate decision.
- **Limits are fixed:**
  - 8,000 input / 1,500 output tokens per request, with a 20% estimation margin (ADR-035);
  - $0.05/task, $0.10/day and $2.00/month, cumulative, in UTC (ADR-029, ADR-033);
  - refuse, never trim (ADR-034).

## Phase 1 — Provider interface, capability types, model defaults

> **Implemented 2026-11-30** (authorised phase 1 only). Verified with `npm run check` on Windows;
> the Ubuntu CI result for the commit is recorded in [STATUS.md](STATUS.md). What exists:
>
> - `src/core/provider.ts`:
>   - provider kinds;
>   - the `ModelProvider` interface (complete, optional stream, health);
>   - the `ProviderRequest` contract, with labelled messages and a required `maxOutputTokens`;
>   - `Usage` with `reported` / `estimated` / `unavailable` origin;
>   - the stream-sequence and health contracts;
>   - capability defaults now fully conservative (`streaming` defaults to `none`).
> - `config/model-defaults.yaml` + `src/providers/model-defaults.ts`: three provisional entries,
>   no prices, resolution (config replaces a default) and filtering.
> - `src/config/schema.ts`: `kind` is `ollama` | `deepseek` | `model-studio`; cloud-only kinds
>   must be `location: cloud`. `kind: openai-compatible` is refused with an explanation.
>
> **Not implemented:** any provider implementation, network code, streaming transport, or use of
> the defaults by a router.

|                   |                                                                                                                                                                                                                                                                                                                  |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Goal**          | One shared provider interface; explicit capabilities; a shipped model defaults file                                                                                                                                                                                                                              |
| **Scope**         | Interface types (complete response, optional stream, usage with `reported` / `estimated` origin, capabilities, health); a model defaults data file validated by the existing `modelCapabilitiesSchema`; config schema change from `kind: "openai-compatible"` to one kind per provider family (C2)               |
| **Depends on**    | —                                                                                                                                                                                                                                                                                                                |
| **Modules**       | `src/core/provider.ts` (existing: capability schema, `ProviderErrorKind`, `meetsRequirements`); `src/providers/` _(new)_; `src/config/schema.ts` (provider `kind`); the model defaults file _(new; location open)_                                                                                               |
| **Tests**         | Interface conformance helpers; defaults file validates and contains no prices; config rejects unknown kinds; `meetsRequirements` filtering against the defaults                                                                                                                                                  |
| **Security gate** | Capabilities default to the conservative values; a provider cannot declare itself `location: local` unless its base URL is loopback (existing rule)                                                                                                                                                              |
| **Acceptance**    | Types compile; schema migration documented in README/config example; boundary test unchanged                                                                                                                                                                                                                     |
| **Out of scope**  | Any network call; any provider implementation                                                                                                                                                                                                                                                                    |
| **Open**          | Resolved in phase 1: the defaults file is YAML at `config/model-defaults.yaml` (read from disk; the release tarball must include `config/`); old `openai-compatible` configs get an explanatory error and are never rewritten. Still open: when entries move from `provisional` to `verified` (phase 6 evidence) |

## Phase 2 — Ollama implementation (local)

> **Complete (2026-12-03).** Implemented 2026-11-30 and verified against a fake server, then
> verified against a real Ollama on the Linux laptop on 2026-12-03.
> `src/providers/ollama.ts` (native API, ADR-036), with config rules: local-only, server-root
> `baseUrl`, default `http://127.0.0.1:11434`.
>
> **Verified against the fake server** (`src/providers/ollama.test.ts`):
>
> - request shape;
> - complete and streaming responses;
> - reported and unavailable usage;
> - error kinds;
> - timeouts and cancellation;
> - health;
> - the output-limit stop;
> - privacy refusals;
> - env-proxy refusal;
> - no content in logs.
>
> **Verified against a real Ollama (owner-run, 2026-12-03)** — the acceptance item "one manual run
> against your local Ollama, recorded":
>
> - **Environment:**
>   - Linux Mint 22.2 on a ThinkPad T14 Gen 2, Node v24.22.3 linux/x64;
>   - Ollama 0.23.1 at `127.0.0.1:11434`, model `qwen2.5:7b`;
>   - AMOS commit `eac98a3`.
> - **Harness:** a temporary script, `smoke-ollama.mjs`, SHA-256 `e0612299…3bcdb9`. It is not in
>   `main`; it is on the temporary branch `tmp/ollama-smoke-harness`, commit `d8b87b2`.
>   - It drove the real code path: `validateConfig`, `createEgressGate`, `httpClientFromConfig` and
>     `createOllamaProvider` (provider id `local`, kind `ollama`).
>   - It had no HTTP client of its own.
> - **Results — 7 checks, 0 failures:**
>   1. **Health:** `ok`, Ollama 0.23.1.
>   2. **Exact-phrase completion:** "AMOS PROVIDER TEST PASSED"; reported usage 40 in / 8 out.
>   3. **Chinese completion:** Chinese characters preserved, no replacement characters, reply
>      contained 成功; reported usage 39 in / 43 out.
>   4. **Non-streaming output limit:** limit 10, reported output 10, finish reason `length`.
>   5. **Streaming output limit:** limit 10, 10 deltas, one terminal `done` with finish reason
>      `length`, reported output 10.
>   6. **Streaming cancellation:** aborted after the first delta; `NETWORK_CANCELLED`, 1 delta
>      received, 0 abort listeners left.
>   7. **Health after cancellation:** `ok`.
>
> **What the real run shows, and no more:**
>
> - On this Ollama and model, the native API reports both token counts.
> - It honours `num_predict` for a 10-token limit, in both modes.
> - In this run, streaming sent one delta per token.
> - A streamed request is cancelled cleanly.
>
> **Still verified only against the fake server:**
>
> - error kinds and timeouts;
> - cancellation of a non-streaming request;
> - the client-side safety stop (Ollama honoured the limit, so it never triggered);
> - the refusal of an over-limit complete response;
> - privacy and env-proxy refusals;
> - behaviour with other models, longer outputs or other Ollama versions.
>
> **Not implemented:** setting `num_ctx` (context window not enforced by the provider, see
> ADR-036), any use by a router or agent, model download or discovery. The provisional
> `contextWindow` for `ollama/qwen2.5:7b` (2,048) is **still unverified**.

|                   |                                                                                                                                                                                                                                              |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Goal**          | A working local provider, the privacy baseline                                                                                                                                                                                               |
| **Scope**         | Request building, streaming parsing, usage, error mapping and the output-limit parameter for Ollama                                                                                                                                          |
| **Depends on**    | Phase 1                                                                                                                                                                                                                                      |
| **Modules**       | `src/providers/ollama` _(new)_; uses `src/core/egress-gate.ts` and `src/net/http.ts`                                                                                                                                                         |
| **Tests**         | A fake Ollama server on loopback: streaming, a complete response, usage present/absent, every error kind, timeouts (existing transport), cancellation, client-side output stop when the limit is ignored                                     |
| **Security gate** | Bodies only via clearance (`local_only` allowed only because `location: local` + `allowPersonalData: true`); offline mode works; env-proxy refusal still blocks                                                                              |
| **Acceptance**    | Fake-server suite passes; one manual run against your local Ollama, recorded (no cost, no key)                                                                                                                                               |
| **Out of scope**  | Cloud providers; budgets; tools                                                                                                                                                                                                              |
| **Open**          | Resolved: native API (ADR-036); usage counts and `num_predict` confirmed on Ollama 0.23.1 / `qwen2.5:7b` (2026-12-03). Still open: whether to set `num_ctx` explicitly; the real context window; one-token-per-chunk beyond the 10-token run |

## Phase 3 — Storage foundation

> **Complete (2026-12-04).** Implemented 2026-12-03 under the owner decisions D1–D11 (ADR-037),
> commit `5e11cab`. Verified on Windows (394 passed, 24 skipped), in CI run 47134344846
> (ubuntu-24.04: 417 passed, 1 skipped; windows-latest: 394 passed, 24 skipped) and on the ThinkPad
> (owner-run `npm run check`, Mint 22.2, Node v24.22.3: 417 passed, 1 skipped). Details for everyday use:
> [STORAGE.md](STORAGE.md). What exists, in `src/storage/`:
>
> - **3a primitives** (`sqlite.ts`, `migrate.ts`): synchronous-only, non-nesting `transaction()`
>   that keeps the original error if a rollback fails; `secure_delete = ON`, `synchronous = FULL`,
>   `trusted_schema = OFF`, defensive mode; `quick_check`; read-only `currentVersion`; SHA-256
>   check of released migration SQL; `foreign_key_check` inside each migration.
> - **3b schema** (`migrations.ts`, migration 2): `conversations`, `tasks`, `messages`,
>   `task_events`, with id/timestamp/label/size/role checks, one user message per task, immutable
>   messages and append-only events.
> - **3c repositories** (`context.ts`, `conversations.ts`, `tasks.ts`, `messages.ts`): bound
>   parameters only, rows validated on read, known secrets refused, output labelled at least as
>   restrictively as its input, atomic complete/stop with safe partial output.
> - **3d recovery** (`recovery.ts`): `running` → `interrupted` at startup, plus the recovery
>   assessment.
> - **3e snapshots** (`store.ts`): `openStore` = open → `quick_check` → private, verified,
>   never-overwritten snapshot → migrate; any snapshot failure aborts the migration.
> - **3f** boundary tests: no interpolated SQL, no extension loading, SQL only in `src/storage/`.
>
> **Not implemented (by decision):** usage and budget tables (phase 4, since added: ADR-038), approvals (M2), deletion
> and retention, encryption, and any CLI or daemon wiring: nothing opens the store yet.
>
> **Open:** none from the plan row below; `secure_delete` scope and stream batching are closed by
> D2 and D7.

|                   |                                                                                                                                                                                                 |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Goal**          | Persisted conversations, tasks and labelled messages                                                                                                                                            |
| **Scope**         | Migrations for conversations, tasks (one per user message, ADR-023), messages with a privacy label each (ADR-028), task events (append-only)                                                    |
| **Depends on**    | Phase 1. SEC-02 gate S1 is met in CI (run 46262421097); the laptop run is recommended before real data                                                                                          |
| **Modules**       | `src/storage/migrations.ts` (existing, append-only), `src/storage/` repositories _(new)_, `src/core/task.ts` (existing state machine)                                                           |
| **Tests**         | Migration up/refusal (existing patterns); restart turns `running` into `interrupted` (`statusAfterRestart`); labels are required (no unlabelled message); refused input (ADR-034) is not stored |
| **Security gate** | DB opened only via `openDatabase` (private dir, ancestors, `0600`, `temp_store=MEMORY`); `PRAGMA secure_delete` decision applied to content tables                                              |
| **Acceptance**    | Repositories tested; schema reviewed; POSIX tests pass in CI                                                                                                                                    |
| **Out of scope**  | Memory/RAG; document storage                                                                                                                                                                    |
| **Open**          | `secure_delete` scope (recommended: content tables); short transactions with batched stream writes, given the synchronous `node:sqlite` API                                                     |

## Phase 4 — Budget reservation and settlement library

> **Implemented (2026-12-04), ADR-038, branch `feat/m1a-phase4-budget`.** It was built under the
> owner's phase 4 authorisation with default policies P1–P18, and it fixes defects D1–D4 of
> [PHASE4_DESIGN_REVIEW.md](PHASE4_DESIGN_REVIEW.md). Verified on Windows (dev PC, Node 24.18.0):
> `npm run check` passes with 514 passed and 24 skipped (36 files), and the secret scan of 117 files
> found nothing. In CI run 47281139715 on `d72b2b4` (merged as `e22c3de`, PR #2), ubuntu-24.04 ran 537 passed and 1 skipped, and windows-latest ran 514 passed and 24 skipped. **There is no ThinkPad run
> yet.** No cloud provider exists, and no cloud request or spending has happened.
>
> - **4a money and prices** (`src/budget/money.ts`, `pricing.ts`, `periods.ts`):
>   - integer µUSD with BigInt intermediates and one round-up;
>   - quoted decimal USD strings, never floats;
>   - dated prices: the latest on or before the request's UTC date;
>   - UTC day and month keys.
> - **4b config** (`src/config/schema.ts`, `providers.ts`, `config/config.example.yaml`):
>   - `cloud.enabled` defaults to `false`, and every cloud provider is disabled until it is set;
>   - `budget` limits that can be lowered but never raised above $0.05, $0.10 and $2.00, with
>     task ≤ day ≤ month;
>   - a `pricing:` list, empty by default.
> - **4c storage** (migration 3; `src/storage/model-requests.ts`):
>   - `model_requests` and the append-only `budget_ledger`, with CHECKs and triggers that tie
>     every amount to its formula;
>   - atomic reservation against task, day and month;
>   - settlement by compare-and-set by the owning session;
>   - clock-anomaly refusal;
>   - numbers-only refusal events.
> - **4d recovery** (`src/storage/recovery.ts`): one top-level transaction that interrupts only
>   requests whose process is gone, and their tasks. It is **not wired to startup** until the
>   phase 8 single-instance lock.
> - **4e guard** (`src/budget/guard.ts`, `src/core/budget-reservation.ts`, `src/core/egress-gate.ts`):
>   - the full lifecycle;
>   - output above 1,500 is refused, never clamped;
>   - the input estimate (`src/budget/tokens.ts`, provisional) is checked against 8,000 with a 20%
>     margin;
>   - a single-use reservation token that the gate requires for every cloud body.
> - **4f Ollama:** the client-side streaming stop uses the shared estimator (P13, ADR-035/036).
>
> **Tests (new):**
>
> - `src/budget/primitives.test.ts`: arithmetic, the float trap, 20,000 seeded never-undercharge
>   cases, UTC periods under four `TZ` values in child processes, price selection, and the
>   estimator.
> - `src/config/budget-config.test.ts`.
> - `src/storage/budget-ledger.test.ts`: the database's own checks, exact µUSD boundaries, midnight
>   and month crossings, settlement, overruns, the clock, and atomic recovery.
> - `src/budget/guard.test.ts`: every refusal before money or bytes, and every settlement outcome,
>   including streams.
> - `src/core/budget-reservation.test.ts`: the real gate and `HttpClient` against a loopback
>   server. Nothing arrives without a genuine, unused token for that provider.
> - `tests/budget-concurrency.test.ts`:
>   - a busy lock fails closed;
>   - 6 processes racing for one day budget admit exactly 16 reservations;
>   - a crashed holder is recovered unverified;
>   - a live process is left alone.
> - Four new rules in `tests/boundaries.test.ts`.
>
> **Mutation checks** (`node scripts/mutation-check.ts`, 2026-12-04): 23 mutants, **22 killed,
> 1 equivalent**. Killed:
>
> - each of the task, day and month limits removed;
> - rounding down;
> - dropping the margin;
> - reserving the requested output instead of 1,500;
> - releasing on timeout;
> - duplicate settlement (code check and compare-and-set removed);
> - `UNIQUE(request_id, kind)` removed, with and without the hash pin;
> - local-time periods;
> - skipping the opt-in in the guard, and in the provider registry;
> - skipping the price model match;
> - skipping the price effective date;
> - a local request treated as cloud;
> - a local ledger charge;
> - bypassing the reservation boundary;
> - allowing output above 1,500;
> - recovering a live process's request;
> - skipping the clock check;
> - raising a ceiling.
>
> The equivalent mutant removes only the code's `state !== "in_flight"` check. The compare-and-set
> `UPDATE … AND state = 'in_flight'` then refuses the second settlement with the same error.
>
> **Review issues** (design review section 14):
>
> | Issue | Status                                                                                                                                       |
> | ----- | -------------------------------------------------------------------------------------------------------------------------------------------- |
> | D1    | Fixed: reservation token                                                                                                                     |
> | D2    | Fixed: refuse above 1,500                                                                                                                    |
> | D3    | Fixed: process-aware recovery, not wired to startup                                                                                          |
> | D4    | Fixed: one top-level transaction                                                                                                             |
> | D5    | Fixed: counts above 10⁹ are kept unverified and flagged                                                                                      |
> | D6    | Fixed: a refusal commits the task transition and its event                                                                                   |
> | D7    | **Partly:** fails closed with `budget_clock` and the newest ledger time; no `doctor` diagnostic yet (nothing opens the store before phase 8) |
> | D8    | Fixed: `settled_uusd` plus a consistency trigger                                                                                             |
> | D9    | Fixed: commit `5eb391b`                                                                                                                      |
> | D10   | **Partly:** revised estimator; calibration against reported counts is phase 6 work                                                           |
>
> **Owner follow-ups:**
>
> - confirm P8's tightening of ADR-029 ("configurable downwards");
> - the Ollama early-stop consequence of P13;
> - a price staleness warning (Q-3);
> - a clock lock-out remedy (Q-7).
>
> **Not implemented:**
>
> - any cloud provider (phase 5, since added: ADR-039);
> - any caller of the guard (phase 7);
> - startup wiring of recovery (phase 8);
> - doctor and report output for budgets.

|                   |                                                                                                                                                                                                                                                                                                                                                                                       |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Goal**          | Cumulative budget enforcement that cannot be bypassed                                                                                                                                                                                                                                                                                                                                 |
| **Scope**         | Config: cloud opt-in switch (default off), per-model USD prices with an effective date, budget limits. Ledger tables. Reservation (worst case, 20% margin on input, 1,500 output) checked against task/day/month remainders in UTC; settlement from reported usage; "unverified" marking; overrun logging                                                                             |
| **Depends on**    | Phase 3 (ledger tables)                                                                                                                                                                                                                                                                                                                                                               |
| **Modules**       | `src/budget/` _(new; name open)_, `src/config/schema.ts` (new `budget`/`cloud`/price sections), `src/storage/`                                                                                                                                                                                                                                                                        |
| **Tests**         | Each cap separately; cumulative across requests and retries; concurrent reservations cannot both fit (atomic transaction); UTC day/month boundaries (a stream crossing midnight is charged to its reservation period); changing `TZ` changes nothing; unknown price → no request; missing usage → reservation stays, marked unverified; overrun disclosure; clock-backwards tolerance |
| **Security gate** | Fail closed everywhere; never labels an estimate as billing                                                                                                                                                                                                                                                                                                                           |
| **Acceptance**    | Every rule above has a passing test; config documented in the example with prices left for you to fill in                                                                                                                                                                                                                                                                             |
| **Out of scope**  | Any provider call; billing APIs                                                                                                                                                                                                                                                                                                                                                       |
| **Open**          | Token estimator implementation (script-aware heuristic; no tokenizer dependency without a decision); currency precision (recommended: integer micro-dollars)                                                                                                                                                                                                                          |

## Phase 5 — DeepSeek and Model Studio implementations (fake servers only)

> **Implemented (2026-12-05), ADR-039, branch `feat/m1a-phase5-cloud-providers`.** It was built
> under the owner's autonomous-mission authorisation of 2026-12-05: **fake servers only**, with no
> real request, no real key and no spending. On Windows (dev PC, Node 24.18.0), `npm run check`
> passes with 687 passed and 24 skipped (41 files), and the secret scan of 128 files found nothing.
> PR CI run 47402745606 (on `08afe80`, before the review fix to the SSE reader) passed: Ubuntu 709
> passed, 1 skipped; Windows 686 passed, 24 skipped.
> The mutation script has 38 mutants: 37 are killed and 1 is equivalent (documented). **There is no
> ThinkPad run.** The CI results are in [STATUS.md](STATUS.md).
>
> - **5a engine** (`src/providers/chat-completions.ts`, `sse.ts`):
>   - one chat-completions engine plus a per-provider dialect;
>   - the key is checked before the gate spends the reservation token;
>   - bodies are built only in the gate;
>   - sanitised errors and a bounded `Retry-After`;
>   - strict usage reporting and strict stream completion;
>   - a client-side stop that counts reasoning text;
>   - opt-in health.
> - **5b providers** (`src/providers/deepseek.ts`, `model-studio.ts`): error and finish-reason
>   tables from the public documentation, each an assumption for phase 6.
> - **5c guard** (`src/budget/guard.ts`): a provider error that carries reported usage (output over
>   the limit) is settled from that usage, so an overrun is booked rather than hidden.
> - **5d tests** (172 new):
>   - `cloud-providers.test.ts`: 128, run for both providers;
>   - `cloud-guard.test.ts`: 20, through the real guard and ledger;
>   - `deepseek.test.ts`: 6;
>   - `model-studio.test.ts`: 11;
>   - `sse.test.ts`: 7;
>   - a new boundary rule: only reviewed engines call `authorizeForProvider`;
>   - 15 `p5-*` mutants, all killed.
>
> **Changed from the table below:** retries, "retry only before the first byte" and the circuit
> breaker are **not** in the providers. A retry needs a new reservation, so they belong to the
> phase 7 router. Providers pass on `Retry-After` and make exactly one request. Tool-call fragments
> are not handled, because AMOS sends no tools in M1. A `tool_calls` finish is refused.
>
> **Not implemented:**
>
> - any real request (phase 6);
> - constructing providers from config (phase 7 router);
> - releasing a reservation whose token was never spent (needs migration 4; the reservation is
>   kept, the safe direction);
> - `enable_thinking` control.

|                   |                                                                                                                                                                                      |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Goal**          | Separate cloud implementations (C2), tested without any real request                                                                                                                 |
| **Scope**         | Per provider: request building, model naming, streaming and tool-call fragment handling, usage location, reasoning-field stripping, error/rate-limit mapping, output-limit parameter |
| **Depends on**    | Phases 1, 4                                                                                                                                                                          |
| **Modules**       | `src/providers/deepseek`, `src/providers/model-studio` _(new)_                                                                                                                       |
| **Tests**         | Fake servers modelled on each provider's public documentation; `Retry-After`; circuit breaker; retry only before the first byte; each retry reserves again                           |
| **Security gate** | SEC-07 rules (bodies only from declared contents, no data in URLs, key only in `Authorization` via `SecretStore.require`); `local_only` never reaches them, including via fallback   |
| **Acceptance**    | Fake-server suites pass; behaviour assumptions listed as "to verify in phase 6"                                                                                                      |
| **Out of scope**  | Real API calls                                                                                                                                                                       |
| **Open**          | Which models; whether reasoning tokens are bounded by the output limit (ADR-035 residual risk). Unbounded models stay unusable under a money budget                                  |

## Phase 6 — Controlled real provider smoke tests (needs explicit authorisation)

> **Authorised 2026-12-05; prepared, no real request yet (ADR-040).**
>
> - Official docs and prices were verified for `deepseek-flash` and `qwen-flash` (International).
> - Thinking is turned off on every request.
> - `scripts/cloud-smoke.ts` was added and tested against fake servers: 16 tests and 6 mutants,
>   all killed.
> - The real steps wait for your config and keys. Runbook:
>   [PHASE6_CLOUD_SMOKE.md](PHASE6_CLOUD_SMOKE.md).
> - **DeepSeek, 2026-12-05:** one real request returned HTTP 402 (insufficient balance). The key
>   was accepted, but there was no completion, so DeepSeek is not connected. The reservation of
>   $0.001814 was kept as unverified. Next: add credit, then one `complete` (ADR-040).

|                   |                                                                                                                                                                  |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Goal**          | Replace assumptions with evidence                                                                                                                                |
| **Scope**         | With your key, configured prices and budget: one minimal request per provider; record model name, usage reporting, streaming, errors and actual cost vs estimate |
| **Depends on**    | Phases 4, 5; your authorisation; provider-console spending limits set (recommended)                                                                              |
| **Tests**         | Manual and recorded; no automated real calls in CI                                                                                                               |
| **Security gate** | Cloud opt-in on only for the test; `allowPersonalData: false`; only `public` test text                                                                           |
| **Acceptance**    | Findings recorded; fake servers corrected where reality differed                                                                                                 |
| **Out of scope**  | Anything beyond a handful of requests within the $0.10 daily budget                                                                                              |

## Phase 7 — Agent loop (no-op tool only)

|                   |                                                                                                                                                           |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Goal**          | One task per message: build context → model → (no-op tool) → final report                                                                                 |
| **Scope**         | Step and time budgets; input-size refusal (ADR-034); cancellation; recovery; local-first routing; no silent local→cloud fallback                          |
| **Depends on**    | Phases 2–4 (phase 5 for cloud routing)                                                                                                                    |
| **Modules**       | `src/agent/` _(new)_                                                                                                                                      |
| **Tests**         | Pure state-transition tests without network; refusal before egress and before reservation; fallback off by default; tool registry refuses effectful tools |
| **Security gate** | Model output and tool results are untrusted data (ADR-006); no real tools                                                                                 |
| **Acceptance**    | Loop tested end to end with fake providers                                                                                                                |
| **Out of scope**  | Real tools, sandbox, approvals UI                                                                                                                         |

## Phase 8 — `amosd` and `amos chat`

|                   |                                                                                                                                   |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| **Goal**          | The daemon as the runtime (C1), the CLI as its client                                                                             |
| **Scope**         | `node:http` + SSE API on `127.0.0.1` (ADR-032); `amos chat` and daemon start/stop/status commands; schema narrowed to `127.0.0.1` |
| **Depends on**    | Phase 7                                                                                                                           |
| **Modules**       | `src/api/` _(new)_, `src/cli/main.ts` (existing command table), `src/config/schema.ts` (`server.host`)                            |
| **Tests**         | Binds only `127.0.0.1`; `EADDRINUSE` → refuse, no fallback; SSE streaming; restart semantics                                      |
| **Security gate** | Phase 9 must be complete before this is considered done                                                                           |
| **Acceptance**    | `amos chat` works with local Ollama through the daemon (manual, recorded)                                                         |
| **Out of scope**  | GUI; remote access                                                                                                                |
| **Open**          | Explicit start vs auto-start (recommended: explicit)                                                                              |

## Phase 9 — IPC authentication and lifecycle

|                   |                                                                                                                                                                                                                                                                  |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Goal**          | Every ADR-030/ADR-032 constraint enforced and tested                                                                                                                                                                                                             |
| **Scope**         | Token generation, storage, rotation and deletion; constant-time compare; `Host` and `Origin` rejection; body/header limits; zod-validated JSON; single-instance lock; shutdown → `interrupted`; approval endpoints separated from IPC auth (design hooks for M2) |
| **Depends on**    | Phase 8                                                                                                                                                                                                                                                          |
| **Tests**         | No token / wrong token / token in URL → rejected; foreign `Host` and any `Origin` → rejected; oversized/malformed → rejected; second instance refused; token file `0600` (POSIX, CI); token never in logs                                                        |
| **Security gate** | Security review of the API before M1 is declared done                                                                                                                                                                                                            |
| **Acceptance**    | All listed tests pass in CI; laptop run recorded                                                                                                                                                                                                                 |
| **Out of scope**  | Unix-socket transport; remote clients                                                                                                                                                                                                                            |
| **Open**          | Stale-lock detection method                                                                                                                                                                                                                                      |

## Phase 10 — Testing and security review

|                  |                                                                                                                                                                                         |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Goal**         | M1 acceptance criteria (M1_LAUNCH_GATE) met with evidence                                                                                                                               |
| **Scope**        | Full suite on Windows, Ubuntu CI and the laptop; a security review of everything added since M0.5 (same method as SECURITY_AUDIT_M0_5); docs updated to "implemented" only where tested |
| **Acceptance**   | Every M1_LAUNCH_GATE criterion checked with a recorded result                                                                                                                           |
| **Out of scope** | M2 features                                                                                                                                                                             |

## Dependency summary

```text
1 ─┬─ 2 ─────────────┐
   ├─ 3 ── 4 ─┬─ 5 ── 6 (authorised)
   │          │      │
   └──────────┴──────┴─ 7 ── 8 ── 9 ── 10
```
