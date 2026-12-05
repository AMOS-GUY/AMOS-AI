# AMOS AI — Development status

_Last updated: 2026-12-05 (M1a phase 6: first real DeepSeek request returned HTTP 402 insufficient balance — key accepted, no completion, $0.001814 reservation kept as unverified; DeepSeek not yet connected; ADR-040)_

## Current phase

**M1a phases 1 (provider foundation), 2 (Ollama provider) and 3 (storage foundation) are complete.
Phase 3 (`5e11cab`) passed on Windows, in CI run 47134344846 (Ubuntu and Windows) and on the
ThinkPad (owner-run, 417 passed, 1 skipped). Phase 4 (budget and usage engine, ADR-038) is
implemented and merged (`e22c3de`). It passes on Windows and in CI run 47281139715 (Ubuntu 537 passed, 1 skipped; Windows 514 passed, 24 skipped). Your ThinkPad run is still needed. Phase 5 (DeepSeek and Model Studio, ADR-039) is implemented
against fake servers only: no real cloud request, key or spending. Phases 6–10 have not started.** Each needs your authorisation. Blueprint: [M1A_IMPLEMENTATION_PLAN.md](M1A_IMPLEMENTATION_PLAN.md).

Phase 1 added:

- the provider interface and contracts (`src/core/provider.ts`);
- `config/model-defaults.yaml` with three provisional entries and no prices;
- provider-family config kinds (`ollama`, `deepseek`, `model-studio`), with `openai-compatible`
  refused.

Phase 2 added `src/providers/ollama.ts`, using Ollama's native API (ADR-036). It is local-only,
with a server-root `baseUrl`. It is verified in two separate ways:

- **Automated, fake server** (`src/providers/ollama.test.ts`, in `npm run check` and CI) covers:
  - request shape, complete and streaming responses, usage;
  - every error kind, timeouts and cancellation;
  - the output-limit stop;
  - privacy and env-proxy refusals;
  - no content in logs.
- **Real Ollama, owner-run on the laptop (2026-12-03): 7 checks, 0 failures.**
  - Setup:
    - Linux Mint 22.2, ThinkPad T14 Gen 2, Node v24.22.3;
    - Ollama 0.23.1 at `127.0.0.1:11434`, `qwen2.5:7b`;
    - AMOS `eac98a3`, through the real config, egress gate, `HttpClient` and
      `createOllamaProvider`.
  - Checks:
    - health;
    - exact-phrase completion (40 in / 8 out);
    - Chinese completion (39 in / 43 out, characters intact);
    - non-streaming output limit (10, `length`);
    - streaming output limit (10 deltas, one `done`, `length`);
    - streaming cancellation (`NETWORK_CANCELLED`, 0 listeners left);
    - health after cancellation.

  Details and what stays fake-server-only:
  [M1A_IMPLEMENTATION_PLAN.md](M1A_IMPLEMENTATION_PLAN.md#phase-2--ollama-implementation-local).

Phase 3 added the storage foundation in `src/storage/` under owner decisions D1–D11 (ADR-037;
everyday description in [STORAGE.md](STORAGE.md)):

- tables for conversations, tasks, labelled messages and append-only task events (migration 2);
- hardened connections (`secure_delete`, `synchronous = FULL`, `trusted_schema = OFF`), safer
  transactions, a startup integrity check, and a verified private snapshot before migrations;
- typed repositories that refuse known secrets, the `secret` label and messages over 256 KiB, and
  restart recovery (`running` → `interrupted`).

Nothing opens the store yet: the daemon arrives in phase 8.
The append-only triggers stop application code, not someone editing the file with your account's
access; hash chaining stays in M6.

Phase 4 added the budget and usage engine (ADR-038; details in
[M1A_IMPLEMENTATION_PLAN.md](M1A_IMPLEMENTATION_PLAN.md#phase-4--budget-reservation-and-settlement-library)):

- integer micro-USD money and dated prices from `config.yaml`;
- UTC periods;
- a provisional token estimator with the 20% margin;
- `cloud.enabled` defaulting to `false`;
- limits that config can lower but not raise;
- migration 3 (`model_requests` and an append-only `budget_ledger`);
- process-aware restart recovery, not wired to startup;
- the metered-request guard.

A cloud request body now needs a single-use budget reservation token at the egress gate, so no
code path can send to the cloud without a committed reservation. Output above 1,500 tokens is
refused, never clamped. Ollama's streaming stop now uses the shared estimator. **No cloud provider
existed in phase 4, nothing calls the guard yet, and no cloud request or spending has happened.**

Phase 5 added the DeepSeek and Model Studio providers (ADR-039; details in
[M1A_IMPLEMENTATION_PLAN.md](M1A_IMPLEMENTATION_PLAN.md#phase-5--deepseek-and-model-studio-implementations-fake-servers-only)):

- one chat-completions engine with a per-provider dialect;
- a budget token required for every request;
- the key checked before the token is spent;
- no retries or fallback;
- sanitised errors;
- strict usage reporting and stream completion;
- reasoning text never returned, but counted toward the output stop;
- over-limit usage settled as an overrun;
- `health()` silent while cloud use is off.

172 new tests run against loopback fake servers and the real guard and ledger. There are 15 new
mutation checks. **Every provider API detail is a documented assumption for phase 6. Nothing
constructs these providers yet (phase 7), and no real cloud request, key or spending was used.**

**Known Ollama limitation:** AMOS does not set `num_ctx`, so the context window is not enforced by
the provider. The provisional `contextWindow` of 2,048 for `qwen2.5:7b` is unverified. No cloud
provider request and no authenticated request has been made.

Every M1 decision is owner-approved and recorded:

- **2026-11-26** (ADR-022–029): CLI-first, one task per message, built-in HTTP layer, model defaults
  file, no proxy, DeepSeek / Model Studio / Ollama, privacy policy, ultra-budget policy.
- **2026-11-29:**
  - **C1** `amosd` + CLI client (ADR-001, ADR-030);
  - **C2** separate provider implementations (ADR-027);
  - **C3** budget definitions (ADR-029);
  - **T-1** loopback TCP `127.0.0.1` (ADR-032);
  - **T-2** UTC budget periods (ADR-033);
  - **T-3** refuse oversized input, never trim (ADR-034);
  - **T-4** 20% estimation margin (ADR-035).

**M1a phases 4–10 are not implemented.** SEC-02 is remediated (ADR-031). It passed in Ubuntu CI
run 46262421097 (`6c1999d`), with the 8 POSIX filesystem tests running there; per-test output needs
a GitHub sign-in. No ThinkPad run was reported at `6c1999d` itself; the later owner runs of the full
suite, which include those tests, passed at `ec67cdf` (344 passed, 1 skipped) and `5e11cab` (417
passed, 1 skipped).

| Milestone              | State                                                                                                                                                                                                                                       |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Architecture & plans   | v0.7; all M1 decisions approved (ADR-001, ADR-022–035); ADR-005 superseded; ADR-004 deferred; ADR-007/008 proposed (M2/M2.5)                                                                                                                |
| M0 Foundation          | Done — Windows + Ubuntu CI (`807d564`) + laptop                                                                                                                                                                                             |
| M0.1 Hardening         | Done — Windows + Ubuntu CI (`c7990ad`, `a8001a3`) + laptop (owner-reported 244/1)                                                                                                                                                           |
| M0.5 Audit             | Done — Windows + Ubuntu CI (`fbe88cf`, run 44813260562) + laptop (owner-reported)                                                                                                                                                           |
| M1 Core agent (CLI)    | **In progress** — phases 1–3 done (Ollama real laptop run 2026-12-03; storage verified on the ThinkPad 2026-12-04); phase 4 implemented (ThinkPad run pending); phase 5 implemented against fake servers (ADR-039); phases 6–10 not started |
| GUI / web dashboard    | Deferred, unscheduled (ADR-022)                                                                                                                                                                                                             |
| M2 Tool execution      | Not started                                                                                                                                                                                                                                 |
| M2.5 Laptop checkpoint | Not started                                                                                                                                                                                                                                 |
| M3 Skills & MCP        | Not started                                                                                                                                                                                                                                 |
| M4 Knowledge           | Not started                                                                                                                                                                                                                                 |
| M5 Remote              | Not started                                                                                                                                                                                                                                 |
| M6 Reliability         | Not started                                                                                                                                                                                                                                 |

## What exists

| Area        | Implemented                                                                                                                                                                   | Tested                                                                                                                                                             |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Tooling     | TypeScript 7.0.2 strict, Biome 2.6.8, Vitest 5.1.1 (forks pool), exact-pinned deps, `npm run check`                                                                           | ✓ Windows                                                                                                                                                          |
| Git hygiene | `.gitignore` (incl. SQLite companions, probe reports), `.gitattributes` (LF), repo-local noreply author email                                                                 | ✓                                                                                                                                                                  |
| Core types  | errors, ids, task state machine + recovery, model capabilities, permission vocabulary                                                                                         | ✓                                                                                                                                                                  |
| Privacy     | labels with `local_only` default, `relabel`, `decideEgress`, **EgressGate** + clearances + secret-value scan                                                                  | ✓ Windows (pure logic, OS-independent)                                                                                                                             |
| Network     | **HttpClient**: headers/idle/total timeouts, cancellation, offline (loopback only), cleared bodies only, no redirects; refuses Node env-proxy mode and URL credentials (M0.5) | ✓ Windows, loopback server; env-proxy reproduction in a child process                                                                                              |
| Config      | paths, strict schema (privacy defaults, required provider policy, timeouts), YAML loader, env overrides, secrets.env                                                          | ✓ (POSIX secrets test: Ubuntu CI at `807d564`)                                                                                                                     |
| Logging     | JSON logger, redaction, content omission, rotating file sink in a private directory                                                                                           | ✓ (POSIX modes: Ubuntu CI*)                                                                                                                                        |
| Storage     | `node:sqlite` wrapper: private dir/files, symlink refusal, `temp_store=MEMORY`, transactions, migrations                                                                      | ✓ (POSIX modes: Ubuntu CI*)                                                                                                                                        |
| CLI         | `amos doctor` (incl. directory privacy), `paths`, `config show`, `version`, per-command `--help`                                                                              | ✓ (POSIX doctor checks: Ubuntu CI*)                                                                                                                                |
| Cloud prov. | phase 5: DeepSeek + Model Studio via one chat-completions engine and per-provider dialects; budget token, key-before-gate, sanitised errors, strict usage (ADR-039)           | ✓ Windows, fake servers only; 172 tests; 15 mutation checks; no real request                                                                                       |
| Budget      | phase 4: µUSD money, dated prices, UTC periods, estimator, guard, reservation token, migration 3 ledger, process-aware recovery (ADR-038)                                     | ✓ Windows + CI; multi-process tests; 23 mutation checks                                                                                                            |
| Boundaries  | static test: only `src/net` does networking, only `src/storage` uses SQLite, only doctor spawns processes                                                                     | ✓                                                                                                                                                                  |
| CI          | ubuntu-24.04 + windows-latest, actions v7                                                                                                                                     | ✓ runs 44750582701 (`c7990ad`), 44788221582 (`a8001a3`), 44813260562 (`fbe88cf`), 46262421097 (`6c1999d`), 47134344846 (`5e11cab`), 47281139715 (`d72b2b4`) passed |

## Verified results log

| Date       | Where                                                           | What                                                                                                 | Result                                                                                                                        |
| ---------- | --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| 2026-11-20 | Windows 11, Node 24.18.0                                        | M0 `npm run check`                                                                                   | pass — 136 passed, 3 skipped                                                                                                  |
| 2026-11-20 | Windows, fresh clone                                            | `npm ci && npm run check`; `npm ci --omit=dev` + built `doctor`                                      | pass                                                                                                                          |
| 2026-11-20 | GitHub Actions ubuntu-24.04 + windows-latest                    | CI run #1 on `807d564`                                                                               | all steps passed (step results via public API; log needs sign-in)                                                             |
| 2026-11-20 | Windows (dev PC, VPN present)                                   | `npm run probe`                                                                                      | script works; **not** representative of the laptop                                                                            |
| 2026-11-20 | Windows, Node 24.18.0                                           | M0.1 baseline `npm run check` (before changes)                                                       | pass — 136 passed, 3 skipped                                                                                                  |
| 2026-11-20 | Windows, clean worktree of `9fe3cea`                            | `npm ci && npm run check` (first M0.1 commit on its own)                                             | pass — 208 passed, 12 skipped                                                                                                 |
| 2026-11-20 | Windows, Node 24.18.0                                           | M0.1 final `npm run check`                                                                           | pass — **230 passed, 15 skipped** (17 files)                                                                                  |
| 2026-11-20 | Windows                                                         | 14 deliberate mutations of M0.1 security rules                                                       | each caught by ≥ 1 failing test                                                                                               |
| 2026-11-20 | Windows                                                         | HTTP transport tests repeated 6×                                                                     | 19/19 each time (no flakiness observed)                                                                                       |
| 2026-11-21 | GitHub Actions ubuntu-24.04 + windows-latest, actions v7        | CI run 44750582701 on `c7990ad`: `npm ci`, `npm run check`, `doctor`                                 | all steps passed on both OSes; no annotations (Node 20 warning gone)                                                          |
| 2026-11-21 | **Laptop**, Linux Mint 22.2, Node 24.22.3 (owner-reported)      | `npm run check`, doctor, security and sandbox smoke tests, probe (M0.1 code)                         | pass — **244 passed, 1 skipped**; details in LINUX_VALIDATION                                                                 |
| 2026-11-21 | Windows, Node 24.18.0                                           | M0.5 `npm run check` after fixes                                                                     | pass — **247 passed, 15 skipped** (21 files)                                                                                  |
| 2026-11-21 | Windows, clean worktree of `f3bc307`                            | `npm ci` (with `ignore-scripts`) + `npm run check`                                                   | pass — 247 passed, 15 skipped                                                                                                 |
| 2026-11-21 | Windows                                                         | 3 mutations of the M0.5 fixes; env-proxy tests run 3×                                                | all caught; 4/4 each time                                                                                                     |
| 2026-11-21 | GitHub Actions ubuntu-24.04 + windows-latest                    | CI run 44813260562 on `fbe88cf` (M0.5)                                                               | all steps passed; no annotations                                                                                              |
| 2026-11-26 | **Laptop** (owner-reported)                                     | validation of the M0.5 commits                                                                       | reported as validated; no counts provided, none recorded                                                                      |
| 2026-11-29 | Windows, Node 24.18.0                                           | SEC-02: `npm run check`; 4 rule mutations                                                            | pass — 253 passed, 23 skipped (22 files); all 4 mutations caught                                                              |
| 2026-11-29 | GitHub Actions ubuntu-24.04 + windows-latest                    | CI run 46262421097 on `6c1999d` (SEC-02 + C1–C3 docs)                                                | all steps passed; the 8 SEC-02 POSIX tests ran on Ubuntu (inferred from the step result)                                      |
| 2026-11-30 | Windows, Node 24.18.0                                           | M1a phase 1: `npm run check`; 6 rule mutations                                                       | pass — 285 passed, 23 skipped (25 files); all 6 mutations caught                                                              |
| 2026-11-30 | Windows, Node 24.18.0                                           | M1a phase 2: `npm run check`; Ollama fake-server suite ×6; 11 mutations                              | pass — 322 passed, 23 skipped (26 files); all 11 mutations caught                                                             |
| 2026-11-30 | GitHub Actions ubuntu-24.04 + windows-latest                    | CI run 46293159681 on `eac98a3` (M1a phase 2)                                                        | all steps passed                                                                                                              |
| 2026-12-03 | **Laptop** (owner-run): Mint 22.2, Node v24.22.3, Ollama 0.23.1 | Real-Ollama smoke test of `eac98a3`, `qwen2.5:7b`, temporary harness (not in `main`)                 | pass — 7 checks, 0 failures                                                                                                   |
| 2026-12-03 | GitHub Actions ubuntu-24.04 + windows-latest                    | CI run 47116673701 on `ec67cdf` (phase 2 docs closure, after reverting the accidental harness merge) | all steps passed on both                                                                                                      |
| 2026-12-03 | **Laptop** (owner-reported): Mint 22.2, Node v24.22.3           | `npm run check` at `ec67cdf`                                                                         | pass — 344 passed, 1 skipped; typecheck, lint, secret scan and build passed                                                   |
| 2026-12-03 | Windows, Node 24.18.0                                           | M1a phase 3: `npm run check`; 14 storage mutations                                                   | pass — 394 passed, 24 skipped (30 files); 13 mutations caught, 1 equivalent (defensive mode is already node:sqlite's default) |
| 2026-12-03 | GitHub Actions ubuntu-24.04 + windows-latest                    | CI run 47134344846 on `5e11cab` (M1a phase 3)                                                        | all steps passed on both — Ubuntu 417 passed, 1 skipped; Windows 394 passed, 24 skipped                                       |
| 2026-12-04 | **Laptop** (owner-run): Mint 22.2, Node v24.22.3                | `npm run check` at `5e11cab` (M1a phase 3)                                                           | pass — 417 passed, 1 skipped (30 files); typecheck, lint (94 files), secret scan (100 files, no findings) and build passed    |
| 2026-12-03 | GitHub Actions ubuntu-24.04 + windows-latest                    | CI run 47164567471 on `9b8be20` (phase 3 docs closure)                                               | all steps passed on both — Ubuntu 417 passed, 1 skipped; Windows 394 passed, 24 skipped                                       |

| 2026-12-04 | GitHub Actions ubuntu-24.04 + windows-latest | CI run 47165590284 on `19b474f` (phase 3 docs) | **Windows failed**: `store.test.ts` "refuses a damaged database…" took 5,625 ms against the 5 s timeout (300 auto-commits); Ubuntu passed. Fixed in `5eb391b` (one transaction, ~19 ms) |
| 2026-12-04 | Windows, Node 24.18.0 | M1a phase 4: `npm run check`; 23 budget mutations | pass — 514 passed, 24 skipped (36 files); secret scan 117 files, no findings; 22 mutations caught, 1 equivalent |
| 2026-12-04 | GitHub Actions ubuntu-24.04 + windows-latest | CI run 47281139715 on `d72b2b4` (M1a phase 4, PR #2, merged as `e22c3de`) | all steps passed on both — Ubuntu 537 passed, 1 skipped; Windows 514 passed, 24 skipped; secret scan 117 files, no findings |
| 2026-12-05 | Windows, Node 24.18.0 | M1a phase 5: `npm run check`; full mutation script (38 mutants) | pass — 686 passed, 24 skipped (41 files); secret scan 127 files, no findings; 37 mutants killed, 1 equivalent. Fake servers only |
| 2026-12-05 | GitHub Actions ubuntu-24.04 + windows-latest | CI run 47402745606 on `08afe80` (M1a phase 5, PR #4) | all steps passed on both — Ubuntu 709 passed, 1 skipped; Windows 686 passed, 24 skipped; secret scan 128 files, no findings |
| 2026-12-05 | Dev PC → api.deepseek.com (owner-authorised) | phase 6: 1 real `complete` request, `deepseek-flash`, thinking off, max_tokens 16 | **HTTP 402 insufficient balance**: key accepted, no completion; usage unavailable; $0.001814 reserved and kept as unverified; cloud disabled again; key not in repo, history, DB or logs |
| 2026-12-05 | Windows, Node 24.18.0 | PR #4 review fix (SSE split CRLF across an empty chunk, +1 test) | pass — 687 passed, 24 skipped (41 files); secret scan 128 files, no findings |

## Environment findings (dev machine, 2026-11-20)

| Item          | Finding                                               | Consequence                                                                                   |
| ------------- | ----------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| OS            | Windows 11 Pro                                        | —                                                                                             |
| WSL2 / Docker | not installed                                         | No local Linux verification; CI or the laptop must run the POSIX tests.                       |
| Node.js       | v24.18.0                                              | Supported minimum but behind security releases 24.22.1/24.22.3 — **owner action** to upgrade. |
| `node:sqlite` | SQLite 3.53.1, FTS5/JSON/STRICT/WAL work              | Release-candidate stability in Node 24 (ADR-003).                                             |
| Git identity  | repo-local `user.email` = GitHub noreply address      | Commits after `807d564` no longer carry the personal email; published history unchanged.      |
| Repository    | `AMOS-GUY/AMOS-AI`, public; `origin/main` = `6c1999d` | The T-1–T-4 decision docs are uncommitted until you authorise a commit.                       |

## Target laptop

Profile and results (owner-reported): [LINUX_VALIDATION.md](LINUX_VALIDATION.md). The requested
run at `6c1999d` (expected 275 passed, 1 skipped) was never reported on its own; it is superseded by
later runs of the full suite. Latest: `npm run check` at `5e11cab` on 2026-12-04 (Mint 22.2, Node
v24.22.3), 417 passed, 1 skipped — the same count as Ubuntu CI. See the verified results log.

## Open decisions for the owner

Phase 4 leaves these for you:

1. **ThinkPad run:** `npm run check` at the merged phase 4 commit. Expected: the Ubuntu CI count.
2. **P8:** confirm that the budget limits may only be lowered. ADR-038 records this as a
   tightening of ADR-029's "all configurable". If you want raising allowed, that needs a new
   decision.
3. **Ollama early stop (P13):** the conservative estimator can end a local answer before
   `num_predict`. Keep it (ADR-035 literal), or loosen it for local providers only.
4. **Price staleness (Q-3)** and a **clock lock-out remedy (Q-7)**: there are none in M1 unless you
   ask for them.
5. **Phase 6 (authorised 2026-12-05, prepared):** add `config.yaml` and the keys as in
   [PHASE6_CLOUD_SMOKE.md](PHASE6_CLOUD_SMOKE.md), then run the smoke commands one provider at a
   time. Original note — **Phase 6 authorisation:** one minimal, budgeted real request per cloud provider, with your key,
   your dated prices and `cloud.enabled: true` only for the test. It confirms the assumptions listed
   in ADR-039. Phase 5 itself was authorised on 2026-12-05 and is done.
6. **Limits only lowered (P8):** still **unresolved**. The implementation is unchanged (config may
   lower the $0.05/$0.10/$2.00 ceilings but not raise them) until you decide.

Earlier phase 4 planning questions are resolved by ADR-038. The configuration needed before any
cloud test (your dated prices, `cloud.enabled`) is listed in [M1A_IMPLEMENTATION_PLAN.md](M1A_IMPLEMENTATION_PLAN.md) and
[M1_LAUNCH_GATE.md](M1_LAUNCH_GATE.md).

## Known limitations

- (\*) The 15 POSIX permission tests are skipped only on Windows. They passed in Ubuntu CI (step
  results; the log needs a sign-in) and on the laptop at M0.1 (owner-reported 244/1).
- Open security finding: SEC-06 (Low). SEC-02 is fixed and passed in CI ([SECURITY_AUDIT_M0_5.md](SECURITY_AUDIT_M0_5.md)).
- The egress gate cannot stop AMOS code that deliberately builds a request body from data it did
  not declare (ADR-017). Only `GET` without a body is allowed past it, and a URL could still carry
  data in its query string.
- Provider endpoints/capabilities come from documentation; none are verified from the laptop.
- Privacy directory paths are validated and stored only; resolution (`~`, symlinks, nesting) comes
  with the M2 path guard.
- Windows: no POSIX permission checks (ACL-based); `amos doctor` notes it for secrets.env.
- Budgets (ADR-038):
  - deleting `amos.db` or changing `AMOS_DATA_DIR` resets them;
  - the token estimator is uncalibrated;
  - a corrected forward clock jump pauses cloud use until real time catches up;
  - nothing calls the guard yet.
- Cloud providers (ADR-039): verified only against fake servers; a reservation is kept, not
  released, when a request fails before its token was spent; not constructed from config until
  phase 7.
