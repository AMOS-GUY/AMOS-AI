# M1 launch gate

_Updated 2026-11-29: confirmations C1, C2 and C3 are owner-approved (ADR-001, ADR-027, ADR-029),
and SEC-02 is remediated in code (ADR-031). Earlier versions are in git history._

## Recommendation: **CONDITIONAL GO — M1a implementation planning can start now**

Every architecture decision M1 needs is approved. Two conditions remain before specific parts of
M1a are built:

1. **SEC-02 must pass on Linux** before AMOS first stores real data. The fix is in code and its rule
   tests pass on Windows, but its 8 filesystem tests are POSIX-only and have not executed anywhere
   yet. They will run in Ubuntu CI once the change is committed and pushed (not authorised in this
   task), and on the laptop.
2. **The local transport choice (T-1)** must be made before the daemon is built: Unix socket vs
   loopback TCP (ADR-030).

Nothing in M1 is implemented. No provider integration, benchmark or authenticated request has been
done.

## M1 = M1a: CLI-first agent core (owner-approved)

| Area       | Decision                                                                                                                                                                                                                                                | Record                           |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- |
| Runtime    | `amosd` local daemon owns orchestration, task execution, permissions, privacy enforcement and provider routing; `amos` CLI is its client; local-only                                                                                                    | ADR-001 (C1), ADR-030            |
| Interface  | CLI-first; GUI deferred, unscheduled                                                                                                                                                                                                                    | ADR-022 (D1)                     |
| Task model | One task per user message; no multi-task orchestration                                                                                                                                                                                                  | ADR-023 (D4)                     |
| Local API  | Built-in `node:http` + SSE, small router, no framework                                                                                                                                                                                                  | ADR-024 (D6)                     |
| Models     | Shipped, configurable model defaults file; selection is configuration                                                                                                                                                                                   | ADR-025 (D7)                     |
| Proxy      | None; the M0.5 env-proxy refusal stays                                                                                                                                                                                                                  | ADR-026 (D8), ADR-020            |
| Providers  | Shared interface, **separate implementations** for DeepSeek, Model Studio, Ollama; capabilities explicit; no bypass of gate or transport                                                                                                                | ADR-027 (C2); ADR-005 superseded |
| Privacy    | `local_only` never to cloud; `personal` only with explicit authorisation; `public` still through the gate; unclassified = `local_only`                                                                                                                  | ADR-028, ADR-006                 |
| Budget     | 8,000 input / 1,500 output tokens **per request** (local and cloud); **cumulative** $0.05/task, $0.10/day, $2.00/month; USD prices with a date; cloud opt-in; local preferred; no silent cloud fallback; no unknown-price requests; reserve-then-settle | ADR-029 (C3)                     |

## Already implemented (M0–M0.5, plus SEC-02 in this change)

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
  pending a Linux run).
- Task state machine; strict config; `amos doctor`; boundary tests.

## Remaining conditions and technical decisions

| #       | Item                                                           | Blocks                    | Status / recommendation                                                                                                 |
| ------- | -------------------------------------------------------------- | ------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| **S1**  | SEC-02 filesystem tests run on Linux (Ubuntu CI and/or laptop) | First persisted user data | Commit and push this change, then run `npm run check` on the laptop (expect 0 failures; Linux shows 1 skipped)          |
| **T-1** | IPC transport: Unix domain socket vs loopback TCP              | `amosd`                   | Recommended: a Unix socket in the private state dir on Linux/macOS, loopback TCP only for Windows development (ADR-030) |
| **T-2** | Budget day/month time zone                                     | Budget component          | Recommended: the laptop's local time zone                                                                               |
| **T-3** | Over-long input: trim history or refuse                        | Context handling          | Recommended: trim the oldest turns; refuse if the current message alone exceeds 8,000                                   |
| **T-4** | Token-estimate safety margin                                   | Budget component          | Recommended: configurable, starting at 1.25×                                                                            |

Configuration needed before _testing_ (not before coding):

- your cloud account(s);
- `privacy.allowPersonalData` for each provider (default stance: `false`);
- USD prices with a date for each cloud model;
- which local model to pull into Ollama.

## Prerequisites before specific M1 components

| Component                               | Must exist first                                                                                                                                                                                                        |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| First persisted user data               | S1; labels stored with every message (ADR-028); a `secure_delete` decision for content tables                                                                                                                           |
| Provider implementations                | Follow the SEC-07 rules: bodies only from declared `contents`, no data in URLs, API key only in `Authorization` via `SecretStore.require`. Establish each provider's real behaviour first (ADR-027 "not verified" list) |
| Budget enforcement                      | T-2, T-4; prices configured; cloud opt-in defaulting to off; atomic reservation in SQLite                                                                                                                               |
| Cloud fallback                          | Off by default; never local → cloud without explicit configuration                                                                                                                                                      |
| `amosd` and local API                   | T-1; ADR-030 properties (token `0600`, constant-time compare, `Host`/`Origin` checks for TCP, single-instance lock, limits)                                                                                             |
| Any tool other than the in-memory no-op | The M2 policy engine; until then the tool registry refuses effectful tools in code                                                                                                                                      |

## Recommended M1a build order

1. Provider interface and capability types; the model defaults file (data); the Ollama
   implementation against a local fake server, then real local Ollama.
2. Conversation, task and usage tables (after S1), including stored labels.
3. Budget reservation and settlement library (after T-2/T-4), tested against fake usage data.
4. DeepSeek and Model Studio implementations against fake servers; then one real call each, with
   your key, inside the budget.
5. Agent loop (one task per message, no-op tool only); cancellation; recovery.
6. `amosd` with the chosen IPC transport (after T-1); `amos chat`.

## Unverified technical dependencies

- **Cloud providers (DeepSeek, Model Studio):** authenticated access, model names, tool calling,
  usage reporting in streams, error formats, pricing and billing currency.
- **Ollama:** behaviour through the API the implementation chooses; local model speed and tool use
  on the laptop.
- **`node:sqlite` stability** (release candidate, ADR-003).
- **Node versions:** the dev PC still runs Node 24.18.0; the laptop and CI run 24.22.x.

## Security limitations carried into M1

- **SEC-02:** fixed in code; Linux verification pending (S1).
- **SEC-06 (Low, open):** CI actions are pinned by tag, not by SHA.
- **SEC-07 (Info):** the gate trusts the provider implementation's body builder, and `GET` URLs
  could carry data (code-review rules).
- **Budgets:** enforced only on estimated and usage-reported costs, never on actual billing; the
  provider console limits are the backstop (ADR-029).
- **IPC:** no peer-credential check is possible without a native addon (ADR-030).

## M1 acceptance criteria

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
