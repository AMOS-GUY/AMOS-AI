# M1 launch gate

_Updated 2026-11-29: T-1 to T-4 closed (ADR-032–035). SEC-02 passed in Ubuntu CI. Earlier versions
are in git history._

## Recommendation: **READY FOR M1a IMPLEMENTATION PLANNING**

Every architecture and technical decision M1 needs is owner-approved and recorded:

- ADR-001, ADR-022–035, including C1–C3 and T-1–T-4;
- SEC-02 is remediated, and passed in Ubuntu CI.

The phased blueprint is [M1A_IMPLEMENTATION_PLAN.md](M1A_IMPLEMENTATION_PLAN.md).

**M1a phases 1 and 2 (Ollama provider) are complete.** Phase 2 was fake-server verified and then
passed a real-Ollama run on the laptop (2026-12-03, Ollama 0.23.1, `qwen2.5:7b`, 7/7 checks).
Phases 3 (storage), 4 (budget engine, ADR-038) and 5 (DeepSeek and Model Studio, ADR-039) are
implemented. Phase 5 was tested against fake servers only: no cloud provider has received a real
request, and no authenticated request has been made. Phases 6–10 need your authorisation. The remaining open
items are implementation-level questions listed per phase in the plan, not architecture decisions.

Recommended, not blocking: run `npm run check` on the ThinkPad at `6c1999d` (expected 275 passed,
1 skipped) so the local Linux record matches CI.

## M1 = M1a: CLI-first agent core (owner-approved)

| Area       | Decision                                                                                                                                                                                                                                                                                                                                                | Record                               |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| Runtime    | `amosd` local daemon owns orchestration, task execution, permissions, privacy enforcement and provider routing; `amos` CLI is its client; local-only; **loopback TCP on `127.0.0.1`**, token-authenticated (loopback is not an authentication boundary)                                                                                                 | ADR-001 (C1), ADR-030, ADR-032 (T-1) |
| Interface  | CLI-first; GUI deferred, unscheduled                                                                                                                                                                                                                                                                                                                    | ADR-022 (D1)                         |
| Task model | One task per user message; no multi-task orchestration                                                                                                                                                                                                                                                                                                  | ADR-023 (D4)                         |
| Local API  | Built-in `node:http` + SSE, small router, no framework                                                                                                                                                                                                                                                                                                  | ADR-024 (D6)                         |
| Models     | Shipped, configurable model defaults file; selection is configuration                                                                                                                                                                                                                                                                                   | ADR-025 (D7)                         |
| Proxy      | None; the M0.5 env-proxy refusal stays                                                                                                                                                                                                                                                                                                                  | ADR-026 (D8), ADR-020                |
| Providers  | Shared interface, **separate implementations** for DeepSeek, Model Studio, Ollama; capabilities explicit; no bypass of gate or transport                                                                                                                                                                                                                | ADR-027 (C2); ADR-005 superseded     |
| Privacy    | `local_only` never to cloud; `personal` only with explicit authorisation; `public` still through the gate; unclassified = `local_only`                                                                                                                                                                                                                  | ADR-028, ADR-006                     |
| Budget     | 8,000 input / 1,500 output tokens **per request** (local and cloud); **cumulative** $0.05/task, $0.10/day, $2.00/month in **UTC** periods; USD prices with a date; cloud opt-in; local preferred; no silent cloud fallback; no unknown-price requests; reserve-then-settle with a **20%** estimation margin; oversized input **refused, never trimmed** | ADR-029 (C3), ADR-033–035 (T-2–T-4)  |

## Already implemented (M0–M0.5 and SEC-02)

- Egress gate with required per-provider `allowPersonalData`, and clearances bound to an origin.
- Secret-value scan of outbound bodies.
- The single HTTP transport, with:
  - enforced timeouts;
  - offline mode (loopback only);
  - no redirects;
  - env-proxy refusal;
  - URL-credential refusal.
- Conservative privacy defaults.
- Private storage: `0700` directories and `0600` files; **ancestor directories checked** (SEC-02,
  passed in Ubuntu CI run 46262421097; ThinkPad run not yet reported).
- Task state machine; strict config; `amos doctor`; boundary tests.

## Decisions closed on 2026-11-29

| #   | Decision                                                                                                           | Record  |
| --- | ------------------------------------------------------------------------------------------------------------------ | ------- |
| S1  | SEC-02 verified on Linux in Ubuntu CI (run 46262421097, `6c1999d`). A local ThinkPad run is separately recommended | ADR-031 |
| T-1 | Daemon IPC: loopback TCP on `127.0.0.1`, token-authenticated, `Host`/`Origin` checks, no fallback                  | ADR-032 |
| T-2 | Budget periods in UTC (daily 00:00 UTC; monthly 00:00 UTC on the 1st)                                              | ADR-033 |
| T-3 | Oversized input refused, never trimmed; nothing sent, no budget used                                               | ADR-034 |
| T-4 | 20% token-estimation margin; never loosens a hard limit                                                            | ADR-035 |

Implementation-level items recorded in the decisions and the plan (not blockers):

- narrow `server.host` to `127.0.0.1`;
- change provider `kind` per C2;
- explicit vs auto-start of the daemon;
- stale-lock detection;
- approval-secret flow (M2);
- Ollama API choice;
- reasoning-token billing per model;
- defaults-file location;
- `secure_delete` scope — closed 2026-12-03: on for the whole database (ADR-037, D2).

Configuration needed before _testing_ (not before coding):

- your cloud account(s);
- `privacy.allowPersonalData` per provider (default stance: `false`);
- USD prices with a date for each cloud model;
- which local model to pull into Ollama.

## Prerequisites before specific M1 components

| Component                               | Must exist first                                                                                                                                                                                                        |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| First persisted user data               | S1 (met in CI); labels stored with every message (ADR-028); a `secure_delete` decision (made: whole database, ADR-037); refused input is never stored (ADR-034)                                                         |
| Provider implementations                | Follow the SEC-07 rules: bodies only from declared `contents`, no data in URLs, API key only in `Authorization` via `SecretStore.require`. Establish each provider's real behaviour first (ADR-027 "not verified" list) |
| Budget enforcement                      | ADR-033 (UTC periods) and ADR-035 (20% margin); prices configured; cloud opt-in defaulting to off; atomic reservation in SQLite. _Engine built in phase 4 (ADR-038); still needed: your dated prices in `config.yaml`_  |
| Cloud fallback                          | Off by default; never local → cloud without explicit configuration                                                                                                                                                      |
| `amosd` and local API                   | ADR-030 and ADR-032 constraints: bind `127.0.0.1` only, token `0600` with defined lifecycle, constant-time compare, `Host`/`Origin` rejection, limits, single-instance lock, no fallback                                |
| Any tool other than the in-memory no-op | The M2 policy engine; until then the tool registry refuses effectful tools in code                                                                                                                                      |

## M1a build order

See [M1A_IMPLEMENTATION_PLAN.md](M1A_IMPLEMENTATION_PLAN.md) for the ten phases, with goals,
dependencies, tests, security gates and acceptance criteria:

1. provider interface and model defaults;
2. Ollama;
3. storage;
4. budget library;
5. DeepSeek and Model Studio against fake servers;
6. authorised smoke tests;
7. agent loop;
8. `amosd` and `amos chat`;
9. IPC authentication and lifecycle;
10. testing and security review.

## Unverified technical dependencies

- **Cloud providers (DeepSeek, Model Studio):** authenticated access, model names, tool calling,
  usage reporting in streams, error formats, pricing and billing currency.
- **Ollama:** behaviour through the API the implementation chooses; local model speed and tool use
  on the laptop.
- **`node:sqlite` stability** (release candidate, ADR-003).
- **Node versions:** the dev PC still runs Node 24.18.0; the laptop and CI run 24.22.x.

## Security limitations carried into M1

- **SEC-02:** fixed and verified in Ubuntu CI; ThinkPad run not yet reported.
- **SEC-06 (Low, open):** CI actions are pinned by tag, not by SHA.
- **SEC-07 (Info):** the gate trusts the provider implementation's body builder, and `GET` URLs
  could carry data (code-review rules).
- **Budgets:** enforced only on estimated and usage-reported costs, never on actual billing; the
  provider console limits are the backstop (ADR-029).
- **IPC:** loopback TCP is reachable by every local user and process, so only the token protects it
  (ADR-032), and no peer-credential check is possible without a native addon (ADR-030).
- **Budget estimates:** a cap can be overshot by at most one request's estimation error if a
  provider reports more tokens than the 20% margin covered (ADR-035). The phase 4 estimator is
  provisional and uncalibrated (ADR-038), so this bound is not yet measured.
- **Budget reset:** deleting `amos.db` or changing `AMOS_DATA_DIR` starts the budget from zero
  (ADR-038, accepted for M1).

## M1 acceptance criteria

_Phase 4 (ADR-038) meets the budget, token-limit and oversized-input criteria **at library level**,
with fake providers and real SQLite, in multi-process tests. The boxes stay open until the agent
loop and daemon use the guard end-to-end (phases 7–8). Phase 5 (ADR-039) adds the cloud providers,
tested through the real guard against fake servers only; phase 6 must confirm them with real,
budgeted requests._

- [ ] **Local:** chat streams end-to-end from Ollama via `amos chat` → `amosd`, including in offline
      mode (manual, recorded).
- [ ] **Cloud opt-in:** with the default configuration, no cloud request is possible (test). After
      opting in with a configured price, chat works with one cloud provider (manual, recorded).
- [ ] **No silent fallback:** a local failure never falls back to cloud unless that is explicitly
      configured (test).
- [ ] **Token limits:** 8,000 input / 1,500 output per request, enforced for local and cloud
      (tests), including a client-side stop if a provider ignores the output limit.
- [ ] **Cumulative budgets:**
  - the task, daily and monthly budgets are cumulative across requests, retries and streaming;
  - a request whose reservation does not fit is not sent;
  - an unknown price means no request;
  - concurrent reservations cannot overspend (tests).
  - periods roll over at 00:00 UTC and are unaffected by the device time zone (tests with `TZ`
    varied; ADR-033).
- [ ] **Oversized input:**
  - a request whose conservative (+20%) input estimate exceeds 8,000 tokens is refused;
  - nothing is trimmed, nothing is sent, and no budget is reserved;
  - the refused content is not logged or stored (tests; ADR-034, ADR-035).
- [ ] **Provider isolation:** each provider implementation has its own fake-server tests (streaming,
      tool-call fragments, usage, error mapping, `Retry-After`). None of them can reach the network
      except through the clearance and `HttpClient` (boundary test).
- [ ] **Privacy:** `local_only` data never reaches a fake cloud provider, including through fallback.
- [ ] **Daemon and IPC:**
  - ADR-030 properties tested (no token → rejected; foreign `Host`/`Origin` → rejected on TCP;
    second instance refused);
  - restart turns `running` into `interrupted`;
  - cancellation stops a stream within 2 s.
- [ ] **Secrets and logging:** no secret appears in logs, the audit log, errors or IPC responses;
      `amos.log` has a single writer (`amosd`).
- [ ] **Full suite:** `npm run check` passes on Windows, in Ubuntu CI and on the laptop.

## Not in M1

- GUI (ADR-022);
- proxy support (ADR-026);
- real tools and the sandbox (M2);
- MCP/REA (M3);
- memory/RAG and document workers (M4);
- remote access (M5);
- multi-task orchestration (ADR-023).
