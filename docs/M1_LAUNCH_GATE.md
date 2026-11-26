# M1 launch gate

_Updated 2026-11-26 with the owner-approved M1 decisions (ADR-022 … ADR-029). The original M0.5
version is in git history (`fbe88cf`)._

## Recommendation: **CONDITIONAL GO — ready for M1a implementation planning**

The documentation is consistent and the decisions M1 depends on are recorded. M1 implementation can
start once **one architecture confirmation** is given (C1 below). Two more confirmations (C2, C3) are
needed before the provider adapter and the budget component, respectively.

Nothing here has been implemented, and no provider integration, benchmark or authenticated request
has been done.

## What M1 is now (owner-approved)

**M1 = M1a: a CLI-first agent core.** No GUI or web dashboard is part of M1 (ADR-022).

| Area       | Approved decision                                                                                                                                                      | Record                |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------- |
| Interface  | CLI-first; GUI deferred and unscheduled                                                                                                                                | ADR-022 (D1)          |
| Task model | One task per user message; no multi-task orchestration                                                                                                                 | ADR-023 (D4)          |
| Local API  | Built-in `node:http` + small router; no framework without a separate approval                                                                                          | ADR-024 (D6)          |
| Models     | Shipped, configurable model defaults file; selection is configuration                                                                                                  | ADR-025 (D7)          |
| Proxy      | None in M1; the M0.5 env-proxy refusal stays                                                                                                                           | ADR-026 (D8), ADR-020 |
| Providers  | DeepSeek, Alibaba Model Studio (Qwen), Ollama, behind a provider abstraction, never bypassing the gate                                                                 | ADR-027               |
| Privacy    | `local_only` never to cloud; `personal` only with explicit authorisation; `public` still through the gate; unclassified = `local_only`                                 | ADR-028, ADR-006      |
| Budget     | 8,000-token context, 1,500-token output, $0.05/task, $0.10/day, $2.00/month; cloud opt-in; local preferred; no silent cloud fallback; fail closed when cost is unknown | ADR-029               |

M1 scope:

- `amosd` on loopback (subject to C1) with token auth;
- `amos chat` and related CLI commands;
- the provider abstraction with DeepSeek, Model Studio and Ollama;
- conversations and tasks in SQLite (one task per message);
- an agent loop with an in-memory no-op tool only;
- streaming and cancellation;
- token and cost budgets;
- a usage ledger and audit log.

## Already implemented (M0–M0.5) that M1 builds on

- Egress gate with provider policy (`allowPersonalData` required) and clearances.
- Secret-value scan of outbound bodies.
- The single HTTP transport, with:
  - enforced timeouts;
  - offline mode (loopback only);
  - no redirects;
  - env-proxy refusal;
  - URL-credential refusal.
- Conservative privacy defaults.
- Private storage.
- Task state machine.
- Strict config.
- `amos doctor`.
- Boundary tests.

Verified on Windows and in Ubuntu CI (run 44813260562 for `fbe88cf`). On the laptop, you report
validating the M0.5 commits (2026-11-26; no counts were provided, so none are recorded).

## Open owner confirmations

| #      | Confirmation                                                                                                                                                                                                                                         | Blocks                                             | Recommendation                                                                                                                                                                                                                                                 |
| ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **C1** | ADR-001: a local service (`amosd`) with the CLI as a client over loopback HTTP, rather than the CLI running everything in-process. ADR-024 (built-in HTTP layer) already presumes the service.                                                       | **Any M1 code** (it decides the process structure) | Confirm ADR-001. The alternative, an in-process CLI with no local listener, is simpler and has a smaller attack surface for a CLI-only M1, but it would mean reworking the structure when a GUI arrives. If you prefer it, ADR-024 becomes unnecessary for M1. |
| **C2** | ADR-005: one OpenAI-compatible adapter for all three providers                                                                                                                                                                                       | The provider component                             | Confirm. All three speak that API, so one adapter means one code path through the gate                                                                                                                                                                         |
| **C3** | ADR-029 details: (a) the interpretation of "context per task" (per request) and "output per task" (task total), with token limits also applying to local models; (b) prices entered by you in USD with an "as of" date, with unknown price = blocked | The budget component                               | Confirm (a) and (b). Provider billing currencies are unverified, and a provider may bill in CNY, which you would convert when entering prices                                                                                                                  |

Configuration choices needed before _testing_ (not before coding):

- which cloud account(s) you will use;
- `privacy.allowPersonalData` for each provider (default stance: `false`);
- prices for each cloud model you enable;
- which local model to pull into Ollama.

## Prerequisites before specific M1 components

| Component                               | Must exist first                                                                                                                                               |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| First persisted user data               | SEC-02 fix (parent-directory check) with a POSIX test, run on Linux; labels stored with every message (ADR-028); a `secure_delete` decision for content tables |
| Provider adapter                        | C2; follow the SEC-07 rules: bodies only from declared `contents`, no data in URLs, API key only in `Authorization` via `SecretStore.require`                  |
| Budget enforcement                      | C3; prices configured; cloud opt-in switch defaulting to off (ADR-029 rule 1)                                                                                  |
| Cloud fallback                          | Off by default; never local → cloud without explicit configuration; the task reports which provider answered                                                   |
| Local API (`amosd`)                     | C1; `Host`/`Origin` checks; bearer token in a `0600` file in the private config dir; single-instance lock                                                      |
| Any tool other than the in-memory no-op | The M2 policy engine; until then the tool registry refuses effectful tools in code                                                                             |

## Unverified technical dependencies

Documented, not assumed:

- **Providers:**
  - authenticated access, model names and tool-calling behaviour for DeepSeek and Model Studio (the
    probe reached them only unauthenticated: 401);
  - their pricing and billing currency;
  - whether usage data is reported in streaming responses.
- **Local models:** speed and tool-calling quality on the laptop (unmeasured).
- **Node:** `node:sqlite` stability (release candidate in Node 24, ADR-003).
- **Dev environment:** the dev PC still runs Node 24.18.0, while the laptop and CI run 24.22.x.

## Security limitations carried into M1

- **SEC-02 (Low, open):** the data directory's parent is not checked.
- **SEC-06 (Low, open):** CI actions are pinned by tag, not by SHA.
- **SEC-07 (Info):** the gate trusts the adapter's body builder, and `GET` URLs could carry data
  (code-review rules).
- **Budgets are estimates:** the per-provider console limits (ADR-029 rule 6) are the backstop.

## M1 acceptance criteria

- [ ] **Local:** chat streams end-to-end from Ollama, including in offline mode (manual, recorded).
- [ ] **Cloud opt-in:** with the default configuration, no cloud request is possible (test). After
      opting in and configuring a price, chat streams from one cloud provider (manual, recorded).
- [ ] **No silent fallback:** a local failure never falls back to cloud unless that is explicitly
      configured (test).
- [ ] **Budgets:**
  - a request whose worst-case cost exceeds the task, daily or monthly budget is refused before
    sending (tests for each);
  - an unknown price or missing usage counts as over budget (test);
  - the 8,000/1,500 token limits are enforced (tests).
- [ ] **Egress path:** every provider request goes through `authorizeForProvider` and `HttpClient`.
      The boundary test passes, and `local_only` data never reaches a fake cloud provider, including
      through fallback.
- [ ] **Adapter behaviour (fake server tests):**
  - streaming;
  - tool-call fragment accumulation;
  - usage parsing;
  - every `ProviderErrorKind`;
  - retry only before the first byte;
  - `Retry-After`;
  - circuit breaker.
- [ ] **One task per message:**
  - tasks survive a restart;
  - `running` becomes `interrupted` and is never silently resumed;
  - cancellation stops a stream within 2 s;
  - the kill switch is persisted.
- [ ] **API security** (if C1 is confirmed): requests without the token, or with a foreign
      `Origin`/`Host`, are rejected.
- [ ] **Secrets and logging:** no secret appears in logs, the audit log or errors; `amos.log` has a
      single writer.
- [ ] **Full suite:** `npm run check` passes on Windows, in Ubuntu CI and on the laptop.

## Not in M1

- GUI or web dashboard (ADR-022);
- proxy support (ADR-026);
- real tools and the sandbox (M2);
- MCP/REA (M3);
- memory/RAG and document workers (M4);
- remote access (M5);
- multi-task orchestration (ADR-023).
