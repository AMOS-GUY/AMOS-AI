# Architecture decision log

Each entry: context → decision → consequences. Status: _proposed_ until the owner approves;
_adopted (M0)_ means it is implemented and the owner can still overturn it.

## ADR-001 Single local service (`amosd`) + thin clients — adopted (2026-11-29, C1)

No microservices, broker or containers. One Node process owns state and side effects; web UI and CLI
are clients over localhost HTTP + SSE. Simpler to secure, deploy and debug on one laptop.

_Owner-approved 2026-11-29 (confirmation C1):_

- **`amosd` is the runtime.** The local background daemon owns runtime orchestration, task
  execution, permissions, privacy enforcement, provider routing and core coordination.
- **`amos` is a client.** The CLI is the primary (in M1, the only) client: it sends requests and
  renders results; it is not the agent runtime.
- **Local-only in M1.** No public or non-loopback listener; nothing is exposed to other machines by
  default.
- **Secured local channel**, with authentication and authorisation requirements in ADR-030.

Not implemented yet.

## ADR-002 TypeScript on Node 24 LTS; root package now, `web/` workspace in M1 — adopted (M0)

Matches the owner's preference, the MCP SDK and REA. _Revised during M0:_ the original "two
workspaces (`apps/server`, `apps/web`)" layout was replaced by "the repository root is the server
package; `web/` is added as an npm workspace in M1". With no UI yet, a workspace layout added
configuration without benefit, and this layout means no code moves when the UI arrives.
_2026-11-26:_ the `web/` workspace is no longer M1 work. The GUI is deferred (ADR-022), so it is
added only when a UI milestone is approved.

## ADR-003 SQLite via built-in `node:sqlite` — adopted (M0), with a caveat

Avoids native addons whose prebuilt binaries download from GitHub at install time.
_Verified on Windows / Node 24.18.0:_ SQLite 3.53.1 bundled, FTS5, JSON functions, STRICT tables,
WAL, read-only second connection, transactions, BigInt reads, Unicode (Chinese) paths — see
`src/storage/storage.test.ts`. No experimental warning is printed.
_Caveat:_ the Node 24 docs mark `node:sqlite` as Stability 1.2 (release candidate), so its API may
still change between Node releases. Mitigation: only `src/storage/` imports it, and the compatibility
tests run on every platform; if it breaks, `better-sqlite3` is the fallback (at the cost of a native
addon).
_Verified on Linux (updated 2026-12-04):_ the same compatibility tests pass in Ubuntu CI on every
push (most recently run 47134344846 on `5e11cab`, ubuntu-24.04) and on the ThinkPad (Linux Mint
22.2, Node v24.22.3: owner-run `npm run check` at `5e11cab`, 417 passed, 1 skipped).

## ADR-004 Static React + Vite UI, not Next.js — deferred (2026-11-26)

`amosd` is the backend; SSR isn't needed; static files deploy offline.
_Deferred together with the GUI (ADR-022)._ To be decided when a UI milestone is approved, together
with browser authentication (former D3).

## ADR-005 OpenAI-compatible adapter first — superseded (2026-11-29, C2)

Covers Qwen (Model Studio compatible mode), DeepSeek and Ollama with one adapter. Internal message
format stays vendor-neutral. Capabilities per model are config data (`src/core/provider.ts`).

_Superseded by your C2 decision:_ the "one adapter" proposal was **not** adopted. M1 uses a shared
provider interface with **separate implementations** for DeepSeek, Model Studio and Ollama, because
OpenAI-compatible APIs must not be assumed to behave identically. The design is in ADR-027. The
vendor-neutral message format and config-driven capabilities stand.

## ADR-006 Policy enforced in code; model output is untrusted — adopted (2026-11-26)

See THREAT_MODEL.md. Non-negotiable.
_Owner-approved 2026-11-26_ through the privacy policy (ADR-028):

- privacy and egress enforcement belong in the AMOS execution/control layer, not only in provider
  code;
- model outputs, external content and tool results are never trusted instructions;
- existing security controls are never weakened to simplify implementation.

## ADR-007 No Docker requirement; bubblewrap for Linux sandboxing — proposed

Docker needs a root-equivalent daemon and registry access. Revisit per skill if needed.

## ADR-008 Release tarball built on dev machine — proposed

Target network makes `npm install` unreliable. Zero native deps make one tarball portable.
_M0 evidence:_ production dependencies are two pure-JavaScript packages (`yaml`, `zod`, both with no
dependencies of their own); the built CLI runs after `npm ci --omit=dev`.

## ADR-009 TypeScript 7 with erasable-only syntax; Node runs `.ts` directly — adopted (M0)

`tsc` (7.0.2) type-checks and emits `dist/`; Node 24 strips types natively, so `node src/cli/main.ts`
and `node scripts/*.ts` run without a build step or a loader dependency (no tsx/ts-node).
Consequences: `erasableSyntaxOnly` forbids enums, namespaces and parameter properties (we use
`as const` unions instead), imports use `.ts` extensions (rewritten to `.js` on emit).
TypeScript 7 ships per-platform native binaries via npm optional dependencies — a dev-only concern,
since the release tarball contains compiled JS.

## ADR-010 Biome for lint + format; Vitest for tests — adopted (M0)

One dev dependency instead of ESLint + Prettier + plugins. `complexity/useLiteralKeys` is disabled
because it conflicts with TypeScript's `noPropertyAccessFromIndexSignature`, which we keep (it
makes reads of unknown keys visible as `obj["key"]`).

## ADR-011 Layered configuration: defaults < `config.yaml` < `AMOS_*` env; secrets separate — adopted (M0)

YAML because the owner edits it by hand and comments matter. Every object is strict (typos are
errors), duplicate keys are errors, and secret-looking keys are rejected with a pointer to
`secrets.env`. Only an explicit list of env vars is read. Secrets come from the environment or a
`secrets.env` file that must be owner-only on POSIX (refused otherwise, like ssh does).
Windows ACLs are not checked — a documented limitation of development on Windows.

## ADR-012 Privacy labels with a single egress gate — adopted (M0), revised (M0.1)

Four labels (`public` < `personal` < `local_only` < `secret`); the most restrictive wins.
_M0.1 revision:_ the M0 `checkEgress(label, destination, { destinationApproved })` API was removed.
It let any caller assert that a destination was approved, which is a bypass. It is replaced by
`decideEgress(label, recipient)` (pure) plus the `EgressGate`, whose provider policy comes only from
config (ADR-016, ADR-017).

## ADR-013 Minimum Node version = the version actually tested (24.18.0) — adopted (M0)

`import.meta.main` needs 24.2+, and `node:sqlite` is release candidate stability, so `engines`,
`amos doctor` and `.nvmrc` claim only what was run. Raise it when a newer version is tested (REA will
need ≥ 24.22.1 in M3).

## ADR-014 Connectivity probe sends no credentials — adopted (M0)

The probe uses unauthenticated GETs; any HTTP status (even 401) proves reachability. Listing models
with a real key was dropped from M0: it would require handling keys in a diagnostic script, and
reachability is the question M0 needs answered.

## ADR-015 Unclassified data is `local_only`; `public` is never a default — adopted (M0.1)

AMOS will handle private documents, source code and personal information. Treating anything
unclassified as shareable would make every forgotten label a leak, so the default is the most
restrictive label that still lets local work happen. Consequences:

- Until you label directories (`privacy.directories`) or opt in to `defaultLabel: personal`, nothing
  unclassified reaches a cloud provider.
- `public` is rejected as a default, with an explanatory error.
- Empty label sets are errors, and unknown labels fail closed.
- Lowering a label needs an explicit owner reclassification with a reason; `secret` can never be
  lowered.
- Duplicate directory entries are rejected, since order-dependent labels could be a silent
  downgrade.

How nested directories resolve (most specific vs most restrictive) is decided with the M2 path guard.

## ADR-016 Every provider must declare `privacy.allowPersonalData` — adopted (M0.1)

Implements M1_READINESS D2 option (a). There is no default: a missing or non-boolean value is a
config error, and the decision function only grants on `=== true`. `false` means public data only.
`local_only` data also needs `location: local`, which the schema already restricts to loopback URLs.
Known limit: a "local" endpoint that is itself a proxy to a cloud service cannot be detected.
Configuring it as `local` is the owner's responsibility (documented in the example config).

## ADR-017 One HTTP transport; bodies only via egress clearances — adopted (M0.1)

`src/net/http.ts` is the only module that calls `fetch` or imports networking modules;
`tests/boundaries.test.ts` fails otherwise. The transport:

- sends a request body only when it carries a genuine `EgressClearance` (a `WeakSet`-registered
  object holding the serialised body) for the same URL origin;
- refuses redirects, which could re-send a body elsewhere;
- allows only `GET` without a clearance.

The gate also refuses bodies containing registered secret values. Threat-model scope: mistakes and
injected instructions, not deliberately malicious AMOS code.

## ADR-018 Timeouts: headers / idle / total; no connect timeout — adopted (M0.1)

Node's built-in `fetch` (undici inside Node) has no public per-request connect timeout. Offering one
would need the `undici` package as a dependency (M1_READINESS D5 option a). Instead (option b),
`connectTimeoutMs` was removed, and a config that still uses it gets an explicit error. It is
replaced by three `AbortController`-based timeouts that the transport really enforces, each tested
against a loopback server:

- `headersTimeoutMs` — until response headers arrive; includes DNS, connect and TLS.
- `idleTimeoutMs` — longest silence between body chunks.
- `requestTimeoutMs` — the whole exchange.

Error codes: `NETWORK_TIMEOUT` (with `phase`), `NETWORK_CANCELLED`, `NETWORK_OFFLINE` and `NETWORK`.

## ADR-019 Private storage: the directory is the boundary — adopted (M0.1)

Sensitive files (database, logs, later backups) live in owner-owned `0700` directories. The
directory is what stops other users reading, creating or swapping files, and it also closes the race
between file creation and `chmod`. Files are kept `0600` as defence in depth.

- SQLite gives its `-wal`/`-shm`/`-journal` files the database file's mode.
- `temp_store = MEMORY` keeps temporary data out of `/tmp`.
- An existing directory open to others is **refused** rather than `chmod`-ed, because it may be a
  folder you chose.
- Symlinked data files are refused.
- Windows relies on profile ACLs, so these checks don't run there.

## ADR-020 Refuse network requests while Node's env-proxy mode is on — adopted (M0.5)

Node 24 can route `fetch` through `HTTP_PROXY` when `NODE_USE_ENV_PROXY=1` or `--use-env-proxy` is
set. In that mode it tunnels even plain-http `127.0.0.1` requests through the proxy (reproduced in
`tests/env-proxy.test.ts`). That would move `local_only` traffic to local models through the proxy
and break offline mode's loopback-only guarantee. Until proxy support is deliberately designed (D8 — decided 2026-11-26: none in M1, ADR-026),
the transport fails closed: it refuses every request in that mode, and `amos doctor` reports it as
FAIL. Plain proxy variables without the mode are ignored by Node's fetch and are harmless.
Re-evaluate on Node upgrades.

## ADR-021 `ignore-scripts=true` for npm — adopted (M0.5)

No dependency needs a lifecycle script; the native TypeScript and Biome binaries arrive as optional
platform packages. Setting `ignore-scripts` in `.npmrc` means a compromised future dependency cannot
run code during `npm ci`, while `npm run <script>` keeps working. Verified with a clean `npm ci` and
`npm run check` in a fresh worktree. If a future dependency genuinely needs an install script, that
needs its own decision.

---

The following records are **owner-approved M1 decisions (2026-11-26)**. They state policy and
design. **None of them is implemented yet**; implementation is M1 work.

## ADR-022 CLI-first; GUI deferred (D1) — adopted (2026-11-26)

M1 is command-line only (`amos chat` and related commands). There is no web dashboard or other GUI
in M1, and no `web/` workspace. The former "M1b — web UI" is removed from M1 and deferred to an
unscheduled later milestone. When one is approved, it brings ADR-004 (React + Vite) and browser
authentication (former D3) with it. Supersedes the M1a/M1b split as recommended in M1_READINESS.

## ADR-023 One task per user message (D4) — adopted (2026-11-26)

Each user message that triggers model work creates exactly one task (`task_…`), linked to its
conversation (`conv_…`). The task is the unit of budgets, cancellation, recovery and audit, using
the existing state machine in `src/core/task.ts`. Not in M1: autonomous multi-task orchestration,
sub-agents, background task chains, or tasks that spawn tasks.

## ADR-024 Lightweight built-in HTTP layer (D6) — adopted (2026-11-26)

`amosd`'s local API uses Node's built-in `node:http` with a small in-repo router, not a framework.
A framework dependency (e.g. Hono) needs a compelling architectural reason **and** a separate owner
approval.

The local API keeps its existing constraints:

- loopback binding only (already schema-enforced);
- bearer token;
- `Host`/`Origin` checks.

Outbound HTTP is unaffected: it stays in `src/net/http.ts` (ADR-017). This decision presumes the
local service of ADR-001 (approved 2026-11-29, C1); the IPC requirements are in ADR-030.

## ADR-025 Configurable model defaults file (D7) — adopted (2026-11-26)

AMOS ships a model defaults file, data and not code: capability values per known model, using
`modelCapabilitiesSchema`, with conservative values. `config.yaml` overrides it. Model selection
(which provider/model a task uses) is configuration; nothing in the core names a specific model.
Values taken from provider documentation are marked unverified until checked. It must not carry
prices; see ADR-029.

_Implemented in M1a phase 1 (2026-11-30):_

- **File:** `config/model-defaults.yaml` (YAML, matching `config.yaml`), loaded and validated by
  `src/providers/model-defaults.ts`.
- **Entries:** `provisional` (minimal lower-bound capabilities) or `verified` (requires
  `verifiedOn`). All three shipped entries are provisional.
- **Overrides:** a `config.yaml` model entry replaces the default entirely.
- **Guards:** price-like fields are rejected, and nothing is fetched.
- **Packaging:** the release tarball (ADR-008) must include `config/`.

## ADR-026 No proxy support in M1 (D8) — adopted (2026-11-26)

M1 makes direct connections only. AMOS must not silently rely on environment proxy configuration.
The M0.5 protection stays exactly as it is (ADR-020): the transport refuses every request while
Node's env-proxy mode is on, and `amos doctor` reports it. Plain `HTTP(S)_PROXY` variables remain
ignored. Adding proxy support later needs a new decision, and local providers must never be proxied.

## ADR-027 M1 providers: DeepSeek, Alibaba Model Studio (Qwen), Ollama — adopted (2026-11-26)

M1 supports exactly these three provider families. Requirements:

- the core stays provider-independent, and provider-specific code lives behind the provider
  abstraction (ARCHITECTURE §8);
- which provider and model a task uses is configuration;
- **no provider implementation may bypass the egress gate or the transport**: bodies go only
  through `EgressGate.authorizeForProvider` and `HttpClient` (ADR-017, enforced by the boundary
  test);
- local models (Ollama) remain the preferred option for privacy-sensitive and offline work.

**Provider architecture (C2, owner-approved 2026-11-29).** One shared provider interface, with a
**separate implementation per provider** (DeepSeek, Model Studio, Ollama), each in its own module
with its own tests.

The interface's responsibilities, illustrative rather than a fixed API:

- produce a complete response, and stream one where the provider and model support it;
- report usage, saying whether figures are provider-reported or estimated;
- report capabilities: streaming, tool calling, structured output, context and output limits;
- run a health check.

Each implementation owns its provider's specifics:

- model naming;
- request parameters (e.g. how the output limit is expressed);
- streaming format and tool-call fragments;
- where usage appears, if at all;
- reasoning-output fields;
- error bodies, status codes and rate-limit signals;
- content-filter responses.

Implementations may reuse provider-neutral helpers (e.g. an SSE line parser), but none may assume
that another "OpenAI-compatible" endpoint behaves like its own. Capabilities are explicit data
(ADR-025), never inferred from the API style.

Privacy and egress cannot be bypassed by a provider. Implementations receive an egress clearance
and the shared `HttpClient`. They cannot call `fetch` or import networking modules (boundary test).
The router, not the provider, decides what data may go where (ADR-028).

Not verified: authenticated access, model names, capabilities, usage reporting and pricing of the
two cloud providers (the probe reached them unauthenticated only), and Ollama's behaviour through
whichever API the Ollama implementation uses. These are the first things M1 must establish, with
your keys and within the budget.

## ADR-028 Privacy classification policy — adopted (2026-11-26)

Confirms ADR-015 and ADR-016, which already implement this, as owner policy:

| Classification | Policy                                                                          | Implemented today?                                                          |
| -------------- | ------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `local_only`   | Never transmitted to cloud providers                                            | Yes: `decideEgress` and the gate deny it for every `cloud` provider         |
| `personal`     | Cloud transmission only with explicit authorisation under the configured policy | Yes: requires the provider's `privacy.allowPersonalData: true` (no default) |
| `public`       | Eligible for cloud processing, still through the egress gate                    | Yes: the gate still applies the enabled check and the secret scan           |
| unclassified   | Treated as `local_only`                                                         | Yes: `DEFAULT_UNCLASSIFIED_LABEL`; `public` is rejected as a default        |

"Unclassified" is not a fourth stored label. It is data without a label, and it receives
`local_only`.

Enforcement belongs in the AMOS execution/control layer (the gate and the transport), never only
in provider code (ADR-006). The **M1 work** is to apply the gate to real provider calls and to label
every stored message. No new privacy engine is needed.

## ADR-029 Ultra-budget policy — adopted (2026-11-26)

Approved defaults, all configurable:

_Definitions confirmed by you on 2026-11-29 (C3). This table replaces the 2026-11-26 wording._

| Limit                                                                             |                             Default |
| --------------------------------------------------------------------------------- | ----------------------------------: |
| Maximum context per **model request**                                             |                        8,000 tokens |
| Maximum generated output per **model request**                                    |                        1,500 tokens |
| Maximum cloud spending per AMOS task (**cumulative** over all its cloud requests) |                               $0.05 |
| Maximum cloud spending per day (cumulative)                                       |                               $0.10 |
| Maximum cloud spending per calendar month (cumulative)                            |                               $2.00 |
| Cloud usage                                                                       |          Opt-in (off until enabled) |
| Local inference                                                                   |                           Preferred |
| Token limits                                                                      |     Apply to local and cloud models |
| Pricing currency                                                                  | USD, with an effective / as-of date |

Rules (M1 implements them; none exists yet):

1. **Cloud is opt-in.** With the default configuration no cloud request is possible. A provider
   entry alone does not enable cloud use; an explicit opt-in setting does.
2. **Local first.** When a suitable local model is configured, it is used. AMOS **never silently
   switches** from a local model to a paid cloud provider: a local failure fails the task, unless
   you have explicitly allowed cloud fallback, and the task then reports which provider answered.
3. **Budgets block, they don't warn.** Before each cloud request AMOS computes a worst-case cost
   (input tokens, estimated conservatively, plus the full output allowance, at the configured price).
   If that would exceed the remaining task, daily or monthly budget, the request is refused and the
   task ends `failed` with reason `budget`. After each request, actual reported usage is recorded
   against the budgets.
4. **No false precision.** Costs are estimates. If a model has no configured price, or the provider
   returns no usage data, the cost is unknown, and **unknown cost under a money budget is treated as
   over budget** (fail closed). Reports label estimates as estimates.
5. **Prices are owner-entered configuration with an "as of" date**, never hard-coded in the core or
   in the model defaults file (ADR-025). Provider prices change without notice.
6. **Recommended additional safeguard:** set a spending limit or a small prepaid balance in each
   provider's own console, where the provider offers one. AMOS's budget is a second line of defence,
   not a guarantee.

**C3 refinements (2026-11-29):**

- **Per request vs per task.** The token limits apply to each model request: 8,000 input and
  1,500 output tokens. The output limit is **not** a total across the task. The money limits are
  cumulative: the $0.05 task budget covers every cloud request the task makes, and the daily and
  monthly budgets cover every cloud request in the period.
- **Reservation before sending.** Before each cloud request, AMOS reserves its worst-case cost:
  conservatively estimated input tokens, plus the full 1,500 output tokens, at the configured price.
  It reserves this against the remaining task, day and month budgets together, atomically, so that
  concurrent requests cannot both fit into the same remainder. If the reservation does not fit, the
  request is not sent.
- **Settlement after the response.** The reservation is replaced by the cost computed from
  provider-reported usage. If the provider reports no usage, the full reservation stays booked and
  the entry is marked "unverified".
- **No bypass.**
  - Every retry is a new request with its own reservation. A failed or aborted attempt keeps its
    reservation unless the provider reports usage for it.
  - Streaming is capped by the requested output limit, and AMOS also stops the stream itself if a
    provider ignores the limit.
  - A follow-up message is a new task (ADR-023), but it still draws on the same daily and monthly
    budgets.
- **Three levels of cost truth:**
  - **estimated** (before the request);
  - **usage-reported** (provider-reported tokens × your configured price);
  - **billed** (what the provider charges, visible only in its console).

  AMOS can enforce only the first two. It reports budgets as "enforced on estimated/usage-reported
  costs", never as verified billing.

- **Unknown price = no request.** A cloud model without a configured USD price and date is never
  called (this replaces rule 4's "treated as over budget", which now applies only to prices).
- **Token limits on local models** bound CPU time and memory, and use the Ollama implementation's
  own parameter names.

**Formerly open technical questions — closed 2026-11-29.** The earlier recommendations (local time
zone, trimming the oldest turns, a 1.25× margin) were **not** adopted:

- Day/month boundaries: **UTC** (ADR-033, T-2).
- Over-long input: **refuse, never trim** (ADR-034, T-3).
- Estimate safety margin: **20%** (ADR-035, T-4).

Known limitations, documented rather than hidden:

- Token estimates before a request are approximate, and Chinese text has a very different
  tokens-per-character ratio from English.
- Providers may bill cached input, reasoning tokens or minimum charges differently from the simple
  model.
- Cloud providers may price in a currency other than USD. You convert when entering the USD price,
  so exchange-rate drift is not tracked.
- An 8,000-token context and a 1,500-token output limit can truncate reasoning-heavy answers.

## ADR-030 Local IPC between `amos` and `amosd`: required security properties — adopted (2026-11-29)

**Established transport:** HTTP + SSE via `node:http` (ARCHITECTURE §3, ADR-024). _The choice
between loopback TCP and a Unix domain socket was closed on 2026-11-29: **loopback TCP on
`127.0.0.1`** (ADR-032, T-1). The comparison below is kept as the record of the options._

| Option                                                   | For                                                                                         | Against                                                                                                              |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Unix domain socket in the private `0700` state directory | Other local users cannot even connect (file permissions); no port; no DNS-rebinding surface | Linux/macOS only, so Windows development needs the TCP variant                                                       |
| Loopback TCP                                             | Works everywhere                                                                            | Any local process or user can connect, so everything rests on the token; browsers can reach it (DNS rebinding, CSRF) |

_The earlier recommendation (a Unix socket on Linux/macOS) was not adopted; see ADR-032 for why
loopback TCP was chosen and which additional constraints apply._

Required properties (they all apply to the adopted TCP transport; ADR-032 adds to them):

1. **No non-loopback listener, ever, in M1.** Schema-enforced for TCP; a socket path must be inside
   AMOS's private state directory.
2. **Authentication:**
   - a random 256-bit bearer token, generated at daemon start;
   - stored `0600` in the private state directory;
   - compared in constant time;
   - never logged, and never accepted from URLs.
3. **Authorisation:** single owner. An authenticated client acts as the owner. Approvals are
   distinct API actions bound to one pending action (ADR-006); chat text is never an approval.
4. **TCP only:** reject requests whose `Host` is not the loopback address and port, and reject any
   request carrying an `Origin` header (no browser access in M1, and no CORS).
5. **One daemon:** a lock file in the state directory, plus refusal to start a second instance.
6. **Limits:** request size, header and idle timeouts on the local API, so a stuck client cannot
   exhaust the daemon.
7. **Shutdown:** on stop, running tasks become `interrupted` (ADR on recovery, ARCHITECTURE §3).
8. **No peer-credential check:** Node cannot read `SO_PEERCRED` without a native addon (ADR-008,
   no native deps). With a Unix socket the directory permissions play that role; with TCP the
   token does.

Not implemented yet.

## ADR-031 Ancestor directories of private storage are checked (SEC-02) — adopted (2026-11-29)

`ensurePrivateDir` now refuses a data or log directory if **any directory above it**, on the path
as given or on its real path, is:

- owned by someone other than you or root;
- writable by group or others, unless it has the sticky bit;
- sticky (like `/tmp`) while the entry inside it belongs to another user;
- impossible to inspect (fail closed).

It checks before creating anything and again after. AMOS never changes permissions of directories
it did not create. `amos doctor` reports the same condition. Windows has no POSIX modes, so the
check doesn't run there.

Rationale: a `0700` directory is only private if nobody else can replace it; whoever can write an
ancestor can rename the entry below and substitute their own. This mirrors the path checks `sshd`
applies (`StrictModes`).

Implemented in `src/platform/private-fs.ts`, with tests in `src/platform/ancestors.test.ts`.
_Linux verification:_ Ubuntu CI run 46262421097 (`6c1999d`) passed every step; the 8 filesystem
tests skip only on Windows, so they ran there. Per-test output needs a GitHub sign-in. Local
verification on the ThinkPad has not been reported yet.

---

The following four records close the last M1 technical decisions (T-1 to T-4). **They are design
decisions; none is implemented.**

## ADR-032 Daemon IPC transport: loopback TCP on `127.0.0.1` (T-1) — adopted (2026-11-29)

`amosd` listens on **IPv4 loopback `127.0.0.1`** only, using HTTP + SSE on `node:http` (ADR-024,
ADR-030). **Loopback is not an authentication boundary.** Every local process and every local user
can connect to a loopback port, so the token is what authenticates.

**Why TCP rather than a Unix domain socket:**

|                        | Loopback TCP                                                                                                                                             | Unix domain socket                                                                                    |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Cross-platform         | Linux, macOS and Windows, one code path                                                                                                                  | Linux/macOS; Windows needs a second path                                                              |
| Linux security         | Any local user or process can connect, so access rests on the token. Browsers can reach it (DNS rebinding, CSRF), so `Host`/`Origin` checks are required | File permissions in the private directory stop other users from connecting at all; no browser surface |
| Authentication         | Bearer token (required either way)                                                                                                                       | Token plus directory permissions                                                                      |
| Dev and test           | Same transport on the Windows dev PC, in CI and on the laptop                                                                                            | Windows needs a different transport, so two variants to test                                          |
| Operational complexity | Port selection and port conflicts                                                                                                                        | Stale socket files; path-length limits                                                                |

TCP wins on one-code-path simplicity, and its weaker isolation is acceptable for a single-user
laptop when the constraints below are enforced. A Unix socket can be added later as a hardening
option through a new decision.

**Constraints** (all mandatory; they extend ADR-030):

1. Bind explicitly to `127.0.0.1`. No wildcard (`0.0.0.0`, `::`), no LAN or other interfaces, no
   public listener, no cloud relay, no remote access in M1.
   - _Implementation note:_ `server.host` in `src/config/schema.ts` currently also accepts `::1`.
     M1a must narrow it to `127.0.0.1`.
2. Every protected request must carry the token in an `Authorization: Bearer` header.
   - The token is 256 bits from `crypto.randomBytes`, compared with `crypto.timingSafeEqual`.
   - It is never accepted in a URL, query string or cookie, and never logged.
3. **Token storage:** a file in AMOS's private state directory, created with `ensurePrivateFile`
   (`0600`, in a `0700` directory whose ancestors pass the SEC-02 checks).
   - On Windows it relies on the per-user ACLs of `%LOCALAPPDATA%` (no mode checks; development
     only).
4. **Token lifecycle:**
   - a new token at every daemon start;
   - the CLI reads the file for each invocation;
   - the daemon deletes it on clean shutdown;
   - a token left by a crashed daemon is useless, because the next start replaces it before
     listening.
5. **`Host` header:** must be exactly `127.0.0.1:<port>`. Anything else is rejected before
   authentication, which defeats DNS rebinding.
6. **`Origin` header:** any request that carries one is rejected. The CLI never sends it, and there
   is no browser client and no CORS in M1. A cross-site page cannot add the `Authorization` header
   without a CORS preflight, which is never granted.
7. **Limits and well-formedness:**
   - request body size limit;
   - header and idle timeouts;
   - JSON-only bodies, validated with zod;
   - malformed requests are rejected with no partial processing.
8. **Single instance:** an exclusive lock file in the state directory. `EADDRINUSE` on the configured
   port is a startup failure, not a reason to try another port or interface.
9. **No automatic fallback to any other transport or address.** If `127.0.0.1:<port>` cannot be
   used, the daemon refuses to start and says why.
10. **Authentication ≠ authorisation.** The token proves only that the caller is a local client of
    this owner's daemon.
    - Approving a pending action is a separate API action, bound to that action and to a
      per-approval secret. That secret is delivered only to the client that is showing the prompt.
    - M2 tools run sandboxed, without access to the state directory, so they cannot read the token
      or the approval secrets. Execution permissions stay with the policy engine (ADR-006).
    - M1 has no effectful tools, so no approvals are exercised yet.
11. **Shutdown:**
    - on `SIGTERM`/`SIGINT` or `amos` stop, stop accepting connections;
    - mark running tasks `interrupted`;
    - cancel provider streams;
    - delete the token file and release the lock.

**Open implementation-level questions** (decide in M1a, not architectural):

- whether `amos chat` auto-starts `amosd` or requires an explicit start (recommended: explicit
  start in M1, so there is no hidden background process);
- how a stale lock from a crashed daemon is detected;
- the exact approval-secret flow (needed in M2).

## ADR-033 Budget accounting in UTC (T-2) — adopted (2026-11-29)

All budget accounting uses **UTC**:

- **Daily period:** from 00:00:00 UTC to the next 00:00:00 UTC.
- **Monthly period:** from 00:00:00 UTC on the 1st of the month to 00:00:00 UTC on the 1st of the
  next month.
- **Storage:** every ledger timestamp (reservation, settlement, audit record) is a UTC ISO 8601
  string, written from `Date` in UTC, never from a local-time string.

Local time may be displayed later but never changes accounting. Changing the device time zone
cannot reset or move a budget period. Accounting is identical on Windows and Linux.

**For you on the laptop (UTC+8):** the daily budget resets at **08:00 local time**, and the monthly
one at 08:00 on the 1st.

How periods apply:

- **Reservations** belong to the period of their reservation timestamp.
- **Settlement** adjusts the same reservation's entry, even if it arrives after a period boundary.
  A stream that runs past midnight UTC is charged to the period in which it was reserved.
- **Retries** are new reservations, each in the period of its own timestamp.
- **Continuations:** a follow-up message is a new task (ADR-023). It reserves in the current period
  and counts against the same daily and monthly budgets.
- **Task budget:** the $0.05 cap is per task across all its requests, whichever periods they fall
  in. A task must also fit the daily and monthly remainders at each reservation.
- **Clock changes:** moving the system clock backwards could make an earlier period look current.
  You, the only user, are trusted with the clock, so this is accepted. M1a should still refuse a
  reservation timestamp earlier than the newest ledger entry by more than a small tolerance, and log
  it (implementation-level).

## ADR-034 Oversized input is refused, never trimmed (T-3) — adopted (2026-11-29)

If a model request's conservatively estimated input (ADR-035) would exceed **8,000 tokens**, AMOS
**refuses** it. It never silently truncates, trims or drops any part of it. "Input" means
everything AMOS would send in that request:

- the system prompt;
- conversation history;
- the new user message;
- any tool results.

So the rule covers history as well as the new message.

The refusal:

- is explicit and understandable: it says the request exceeded the supported limit, by roughly how
  much, and what you can do (shorten the message, or start a new conversation);
- happens **before** the egress gate and the transport, so nothing is sent to any provider;
- reserves and consumes **no** budget;
- ends the task `failed` with reason `input_too_large`;
- is logged with sizes and token estimates only. The refused content is not written to logs or the
  audit record, and is not stored as a conversation message.

**Consequence to know about:** with an 8,000-token cap and no trimming, a long conversation will
eventually be refused, after which a new conversation is needed. That is the intended trade-off
for M1.

Future chunking, summarisation or context management (M4) must be a deliberate, visible operation
that you can see and control. It must never bypass the token limits, privacy labels, egress gate or
budgets. It is not part of M1.

## ADR-035 Token estimation with a 20% safety margin (T-4) — adopted (2026-11-29)

AMOS estimates tokens before a request because providers count tokens with their own tokenizers,
which are not available locally for every provider. The estimates are therefore approximate. Chinese
and English text also differ greatly in tokens per character. Provider-reported usage, after the
request, is the reference.

A **20% conservative margin** applies wherever an estimate is used to decide whether something
fits: `conservative = ceil(estimate × 1.20)`.

| Use                                                              | Rule                                                                                                                                                                                                                                                                              |
| ---------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **8,000-token input cap**                                        | The conservative estimate of the exact rendered request must be ≤ 8,000, otherwise refuse (ADR-034). In effect, the raw estimate must be ≤ ~6,666. The margin makes the cap stricter, never looser.                                                                               |
| **1,500-token output cap**                                       | Sent to the provider as the request's output limit, in the provider's own parameter. That is an exact provider-side cap, so no margin applies to it. If a provider ignores it, AMOS stops the stream client-side once the conservative estimate of streamed output reaches 1,500. |
| **Cost reservation**                                             | Worst case = conservative input estimate × input price + 1,500 × output price. It must fit the task, day and month remainders (ADR-029, ADR-033).                                                                                                                                 |
| **Settlement**                                                   | Provider-reported usage × configured price replaces the reservation and is authoritative for the ledger. Without reported usage, the reservation stays booked and is marked "unverified".                                                                                         |
| **Retries, continuations, streaming, several requests per task** | Each request is estimated and reserved on its own. The margin applies per request and never accumulates into permission to exceed a limit.                                                                                                                                        |

The margin never permits exceeding a limit. The hard limits stay exactly:

- 8,000 input tokens and 1,500 output tokens **per request**;
- $0.05 per task, $0.10 per day and $2.00 per calendar month, **cumulative**.

**Residual risk, disclosed:** if a provider reports more input tokens than the conservative
estimate (the margin was too small), the settled cost can exceed the reservation. A cap can then
be overshot by at most that one request's estimation error. After such an overrun, no further cloud
request is allowed in a period whose remainder is exhausted. The overrun is logged, so the margin
can be reviewed with real data.

Some models count reasoning tokens outside the output limit. Unless a provider guarantees that the
output cap bounds everything billed, such models cannot be used under a money budget. That has to
be established per provider in M1a.

**Three different estimates, kept separate** (recommended implementation):

1. **Context tokens:** estimated from the exact messages the provider implementation will send,
   after rendering, not from raw user text. These drive the 8,000 check.
2. **Payload bytes:** the HTTP body size, limited separately by the transport and the local API
   (ADR-032), independent of tokens.
3. **Monetary cost:** tokens × configured USD price, at the levels estimated, usage-reported and
   billed (ADR-029). Only estimated and usage-reported are visible to AMOS.

## ADR-036 Ollama provider: native API, local-only, server-root endpoint — adopted (2026-11-30)

Made while implementing M1a phase 2. It resolves the plan's open question (native API or
OpenAI-compatible), and it tightens a phase 1 rule.

**API.** AMOS uses Ollama's **native** API:

- `POST /api/chat` with `{ model, messages, stream, options: { num_predict } }`;
- `GET /api/version` for health.

The native API reports token counts (`prompt_eval_count`, `eval_count`) and takes the output limit
as `options.num_predict`. These details come from Ollama's public documentation. They were first
verified only against a fake server. _Update 2026-12-03:_ a real run on the laptop then confirmed
them for a 10-token limit, in complete and streaming mode (Ollama 0.23.1, `qwen2.5:7b`; see
STATUS.md). The context-window note below still stands.

**Local-only in M1.** An `ollama` provider must be `location: local` on a loopback URL. A remote
Ollama, even over https and declared `cloud`, is refused. Phase 1 had accepted that, and the test
was changed to assert refusal. Ollama is the privacy baseline, and a remote "Ollama" is just
another cloud endpoint, which would need its own decision.

**Endpoint.**

- `baseUrl` is the Ollama **server root**, with no path. AMOS adds `/api/*` itself, so a trailing
  `/v1` is refused with an explanation.
- `baseUrl` may be omitted, and then defaults to `http://127.0.0.1:11434`.
- The provider re-checks all of this at construction (defence in depth).

**Behaviour:**

- **Gate and transport:** request bodies go only through `EgressGate.authorizeForProvider` and
  `HttpClient`. Only role and content are sent; privacy labels stay in AMOS.
- **No retries or fallback:** one attempt per call, and no fallback to any other provider.
- **Nothing automatic:** no model downloads, no model discovery, and no tools.
- **Errors:**
  - they carry a `ProviderErrorKind`;
  - they never include server-supplied text, since a misbehaving server could echo the prompt;
  - cancellation and the env-proxy refusal pass through unchanged.
- **Usage:** `reported` only when both counts are present, otherwise `unavailable`.
- **Output limit:**
  - a complete response reporting more output tokens than requested is refused, never returned;
  - a stream that exceeds the limit is stopped and ends with `length`. The trigger is more chunks
    than the limit (Ollama sends roughly one token per chunk, unverified), or more than 32
    characters per allowed token. This heuristic is provisional until the phase 4 estimator
    exists.
- **Context window not enforced.** AMOS does not set `num_ctx`, so Ollama applies its own default
  context size and truncates longer prompts itself. AMOS's input gate (phase 7, ADR-034/035) must
  keep requests within the model's configured `contextWindow`, which the shipped default keeps at a
  conservative 2,048.

## ADR-037 Storage foundation: schema, durability and recovery (M1a phase 3) — adopted (2026-12-03)

Owner decisions D1–D11 from the Phase 3 storage review, approved on 2026-12-03, and the
implementation rules that follow from them. Implemented in `src/storage/` and described for
day-to-day use in [STORAGE.md](STORAGE.md).

| #   | Decision                                                                                                                                                                          |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | Phase 3 stores conversations, tasks, messages and task events only. Usage and budget tables come in phase 4, approvals in M2.                                                     |
| D2  | `secure_delete = ON` for the whole database. (SQLite cannot scope it to some tables.) A future delete feature must checkpoint the WAL.                                            |
| D3  | Content containing a known secret value is refused, never silently redacted.                                                                                                      |
| D4  | The `secret` label is never stored with a message.                                                                                                                                |
| D5  | `synchronous = FULL`, so a committed change survives a power loss (needed for the budget ledger).                                                                                 |
| D6  | A private snapshot, written with `node:sqlite`'s backup API, before migrating an existing database.                                                                               |
| D7  | The assistant message is stored once at the end of a stream. Partial text is kept (`complete = 0`) on cancellation or error only if it passes the same checks as complete output. |
| D8  | No deletion or retention feature in phase 3.                                                                                                                                      |
| D9  | No database encryption in M1; rely on full-disk encryption.                                                                                                                       |
| D10 | 256 KiB (UTF-8) per stored message.                                                                                                                                               |
| D11 | `PRAGMA quick_check` at startup; a failure stops AMOS rather than using or repairing the database.                                                                                |

**Implementation rules:**

- **Transactions** (`transaction()` in `src/storage/sqlite.ts`): `BEGIN IMMEDIATE`, short and
  synchronous. A callback that returns a promise is refused and rolled back; transactions do not
  nest; a rollback is attempted only while `db.isTransaction` is true, and if it fails the original
  error is the one thrown.
- **Connection hardening** in addition to the existing settings: defensive mode (node:sqlite
  already refuses schema-corrupting statements by default; AMOS sets it explicitly),
  `trusted_schema = OFF`, extension loading left off.
- **Migrations:** each released migration carries the SHA-256 of its SQL, checked at every start;
  `PRAGMA foreign_key_check` runs inside each migration's transaction; `currentVersion` no longer
  writes, so it works on read-only connections.
- **SQL:** every value is a bound `?` parameter; no SQL is built by interpolation or concatenation,
  and only `src/storage/` runs SQL (both enforced by `tests/boundaries.test.ts`). Rows read back
  are validated (ids, statuses, labels) before use.
- **Tasks:** every status change goes through the state machine (`src/core/task.ts`) as a
  compare-and-set update with its `task_events` row in the same transaction. Input refused under
  ADR-034 creates a task directly as `failed` / `input_too_large` with no message. At startup,
  `running` tasks become `interrupted` with reason `restart`.
- **Labels:** an assistant message gets the most restrictive label of the conversation's stored
  messages plus any extra input the caller declares, so output is never less restricted than its
  input. With no labelled input at all, nothing is stored.
- **Snapshots:** `<data>/snapshots/amos-schema<from>-to<to>-<UTC>.db`, created exclusively
  (`wx`, `0600`) in a private directory, verified (integrity and version) before migrating. Any
  failure removes only the file this attempt created and aborts the migration.

**Audit limitation (accepted for M1):** the triggers that make `task_events` append-only and
`messages` immutable stop ordinary application-level modification. They do not stop someone with
OS-level access to your account from editing the database file directly. Cryptographic hash
chaining of the audit trail remains planned for M6 (THREAT_MODEL T14).

**Not implemented:** usage records, budget ledger (phase 4), approvals (M2), system-level audit
events, deletion and retention, encryption, and any command or daemon that opens the store.

_Verified (2026-12-04):_ commit `5e11cab` passed CI run 47134344846 (ubuntu-24.04 417 passed,
1 skipped; windows-latest 394 passed, 24 skipped) and owner-run `npm run check` on the ThinkPad
(Mint 22.2, Node v24.22.3: 417 passed, 1 skipped).

## ADR-038 Budget and usage engine (M1a phase 4) — adopted (2026-12-04)

The owner authorised phase 4 on 2026-12-04 with default policies P1–P18 and four required
defect fixes (D1–D4) from [PHASE4_DESIGN_REVIEW.md](PHASE4_DESIGN_REVIEW.md). This ADR records
what was built. It implements ADR-029 (with C3), ADR-033, ADR-034 and ADR-035. **No cloud
provider exists yet** (phase 5). The engine is tested with fake providers only, and no cloud
request or spending has happened.

**Money and prices**

- **Units (P1).** Integer micro-USD (µUSD). Intermediate products use BigInt. A cost is rounded
  **up** once, at the end: `ceil((in × priceIn + out × priceOut) / 10⁶)`. Floating point never
  touches money, and `tests/boundaries.test.ts` refuses `parseFloat` in `src/budget/` and
  `src/config/`.
- **Prices (P2, P3).** Prices live only in `config.yaml` under `pricing:` as quoted decimal USD
  strings per million tokens, with at most 6 decimals and at most $1000. Each carries
  `effectiveFrom`, a real UTC date. AMOS uses the latest entry on or before the request's UTC date.
  Duplicates, unknown providers, local providers and YAML numbers are refused. Prices never expire.
  An unknown price blocks the request (`price_unknown`).
- **Ceilings (P8, P18).** `budget.perTaskUsd`, `perDayUsd` and `perMonthUsd` default to $0.05,
  $0.10 and $2.00. Config may **lower** them, but never raise them above those values. It must
  also keep task ≤ day ≤ month. Environment variables cannot change them.
  _This tightens ADR-029's "approved defaults, all configurable" to "configurable downwards". It
  follows the owner's P8 instruction of 2026-12-04. If you want raising allowed (for example with a
  warning), that needs a new decision. The check is one `superRefine` in `src/config/schema.ts`._

**Requests**

- **Output (P4, D2).** A request may ask for at most 1,500 output tokens. A larger request is
  **refused** with `TOKEN_LIMIT` (the task fails `output_too_large`). It is never clamped, local or
  cloud. A cloud reservation always covers the full 1,500.
- **Input (P5, ADR-034/035).** `src/budget/tokens.ts` gives a provisional, dependency-free,
  script-aware estimate (`ESTIMATOR_VERSION = 1`) with a 20% margin. The conservative value must be
  ≤ 8,000, or the task fails `input_too_large` and nothing is trimmed. **The estimator makes no
  accuracy claim.** It has not been calibrated against real tokenizers. Its rules:
  - alphanumeric runs: digits count 1 each; letters count ⌈n/3⌉, or ⌈n/2⌉ in runs over 12;
  - other ASCII characters count 1 each;
  - CJK characters count 1 each;
  - other non-ASCII characters count their UTF-8 byte length.
- **Cloud opt-in (P9).** `cloud.enabled` defaults to `false`. Until you set it, every cloud
  provider is disabled in the egress gate's policy, and the guard refuses cloud requests with
  `cloud_disabled`. Local Ollama needs no opt-in, no price and no reservation.

**The guard** (`src/budget/guard.ts`) is the only way to send a metered request. Its order:

1. output limit;
2. input limit;
3. cloud opt-in;
4. privacy precheck (the gate's own decision, with nothing booked yet);
5. price;
6. **atomic reservation**;
7. a reservation token;
8. the provider call, outside any transaction;
9. settlement in `finally`.

Refusals at steps 1–6 fail the task with a numbers-only `task_events` entry (P11). Nothing is
reserved or sent.

**D1: the reservation is an enforced boundary.** After step 6 commits, the guard issues an
unforgeable, single-use `BudgetReservation` token for one provider (`src/core/budget-reservation.ts`,
module-private WeakSet). `EgressGate.authorizeForProvider` refuses to clear a body for a **cloud**
provider without a genuine, unused, unrevoked token for that provider. The transport sends only
cleared bodies. So a future cloud provider that skips the guard, forgets `request.budget`, forges,
copies, reuses or borrows a token cannot get a byte onto the network. `src/core/budget-reservation.test.ts`
proves this with the real gate and `HttpClient` against a loopback server. The boundary test allows
only the guard to issue and revoke tokens, and only the gate to consume them. Local providers need
no token. Like the clearance, this stops mistakes and injected instructions, not deliberately
malicious AMOS code.

**Storage (migration 3, `model_requests_budget_ledger`)**

- **`model_requests`.** One row per attempt, local or cloud. It records:
  - the owner session (a UUID per process) and pid;
  - the estimate and the token limits;
  - a snapshot of the price used;
  - the reservation;
  - the outcome, the reported usage and the settled cost;
  - any usage anomaly.

  `CHECK` constraints and triggers enforce the rules in the database itself:
  - the reservation must equal the formula;
  - a local row carries no money;
  - the settled cost must equal the reported usage at the snapshot price;
  - a finished row is final;
  - fixed columns never change;
  - no row is ever deleted.

- **`budget_ledger`.** Append-only, with `UNIQUE(request_id, kind)`: one `reserve` row and at most
  one `settle` row per request. Committed spend is the sum of the ledger rows for the task, the UTC
  day or the UTC month. Open reservations count in full. Triggers tie each row to its request:
  - a `reserve` row must match an in-flight cloud request;
  - a `settle` row must equal `settled − reserved` for reported usage, or 0 when unverified;
  - local requests can have no ledger rows.

**Settlement (P6, P15).**

- Reported usage settles at the reserved price. A positive difference is an **overrun**: it is
  logged and counts in full, so it blocks the next request that no longer fits.
- In every other case the full reservation stays, marked `unverified`:
  - no usage;
  - only estimated usage;
  - an error or timeout;
  - a cancellation;
  - a stream that stopped early or broke off.
- Out-of-range counts (> 10⁹) are flagged `out_of_range` and kept unverified.
- Output above the request's limit (`output_over_limit`) and input below a quarter of the raw
  estimate (`input_below_estimate`) are flagged and logged, but settled as reported.
- Settlement is a compare-and-set by the owning session, exactly once. If it fails, for example on
  a full disk, the request stays in flight and fully charged, and the failure is logged.

**Clock (P7, ADR-033).** If the clock is more than 5 minutes behind the newest ledger entry, every
reservation is refused with `budget_clock`. Periods never reset because the clock moved. A forward
jump that is later corrected therefore pauses cloud use until real time catches up. There is no
override command in M1.

**Recovery (P17, D3, D4).** `recoverAfterRestart` handles in-flight requests and running tasks in
**one top-level transaction**, with no nesting.

- It interrupts only requests whose owner process is gone:
  - not its own session's requests;
  - not those of a pid that `process.kill(pid, 0)` reports alive;
  - nor the tasks those live requests belong to.
- Each interrupted cloud request gets an `unverified` settle row of 0, so its reservation stays
  charged.
- **It is a primitive, not wired to startup.** Nothing opens the store until the phase 8 daemon. A
  live-pid check cannot rule out pid reuse, so wiring it in waits for the phase 8 single-instance
  lock.

**Ollama (P13).** The client-side streaming stop now uses the shared estimator. It stops when the
conservative estimate of the streamed text exceeds `maxOutputTokens`, as ADR-035/036 intended. This
replaces the provisional 32-characters-per-token rule. Because the estimate is deliberately
generous, a local answer can be cut off before the model's own `num_predict` limit. No money is
involved.

**Known limitations (accepted for M1):**

- deleting the database, or pointing `AMOS_DATA_DIR` elsewhere, resets the budget (Q-12); the
  provider console limit (ADR-029 rule 6) is the backstop;
- the append-only triggers stop application code, not edits of the file by someone with your
  account's access (as ADR-037);
- estimates are uncalibrated;
- the Windows CI and dev-PC results do not replace a ThinkPad run.

**Phase 5 requirements for every cloud provider:**

- pass `request.budget` to `authorizeForProvider`;
- map the provider's total billed output, including reasoning tokens, into `outputTokens`, and
  report usage only as `reported` when the provider returned it;
- send `maxOutputTokens` in the provider's own parameter;
- use the shared estimator for any client-side stop.

## ADR-039 Cloud providers: DeepSeek and Model Studio (M1a phase 5) — adopted (2026-12-05)

The owner authorised phase 5 on 2026-12-05 in the autonomous mission brief. The brief allowed
**fake servers only**: no real DeepSeek or Alibaba request, no real key, no spending and no paid
inference. This ADR records what was built. **Every provider behaviour below comes from public
documentation and is verified only against local fake servers.** Phase 6 (a real, budgeted call)
must confirm it.

**Shape.** One engine, `src/providers/chat-completions.ts`, holds what both documented
chat-completions APIs share: `POST {baseUrl}/chat/completions`, `GET {baseUrl}/models` and SSE
streaming (`src/providers/sse.ts`). Each provider supplies a frozen **dialect** with two
functions. `errorKind(status, code)` maps an HTTP status and an allow-listed error code to a
`ProviderErrorKind`. `finishReason(reason)` maps the provider's finish reason to `stop`, `length`,
`content_filter`, an error kind, or "unknown". This keeps ADR-027: neither provider is treated as a
generic "OpenAI-compatible" endpoint.

- `src/providers/deepseek.ts`: 402 means `quota`; `insufficient_system_resource` means
  `unavailable`.
- `src/providers/model-studio.ts`: error codes are checked before the status:
  - `data_inspection_failed` → `content_filter`;
  - `Arrearage` / `insufficient_quota` → `quota`;
  - `InvalidApiKey` → `auth`.

  `baseUrl` includes the region-specific `/compatible-mode/v1` path.

**Construction** refuses (with `CONFIG_INVALID`, or `SECRET_MISSING` for an absent key):

- a non-cloud `location`;
- credentials, a query or a fragment in the URL;
- plain `http` except to loopback (for fake servers);
- a missing `apiKeyEnv`.

**Request path** (in order):

1. request validation;
2. the output limit;
3. reading the key (must be 8–512 printable ASCII characters). A missing or malformed key fails
   **before** the gate, so it never consumes the reservation;
4. `EgressGate.authorizeForProvider` with `request.budget`, which spends the single-use reservation
   token (ADR-038 D1) and applies privacy classification, `local_only` refusal and the secret scan;
5. one HTTP request through the shared `HttpClient` (timeouts, cancellation, offline mode, no
   redirects, response-size cap).

The body is `{model, messages, max_tokens, stream}`, plus `stream_options.include_usage` when
streaming. The key goes only in the `Authorization` header.

**Decisions inside the brief's limits:**

- **No retries in providers.** A retry would need a second reservation, so it belongs to the
  phase 7 router. A bounded `Retry-After` (0–3,600 whole seconds) is passed on in the error's
  details. The circuit breaker is also deferred to phase 7. There is no fallback and no provider
  switching.
- **Sanitised errors.** An error message contains only the provider name, the HTTP status and the
  error kind. Provider text is never copied: a server can echo the prompt or the key. Error bodies
  are parsed only when they are at most 64K characters, and only to find an error code. The read
  itself is bounded by the HttpClient response cap (32 MiB).
- **Usage.** Usage is `reported` only when `prompt_tokens` and `completion_tokens` are both
  non-negative safe integers. Otherwise it is `unavailable`, and the full reservation is kept
  (ADR-038). `completion_tokens` is assumed to include reasoning tokens. Prompt-cache discounts are
  ignored, which can only over-charge.
- **Over-limit output.** If a provider reports more output than `max_tokens`, the request fails
  but still carries the reported usage, in the error's `details.usage` or the stream's usage event.
  `BudgetGuard` settles it (`src/budget/guard.ts`, `reportedUsageOf`), so the real cost and the
  `output_over_limit` anomaly are booked, not hidden behind the reservation.
- **Reasoning text** (`reasoning_content`) is never returned to the caller. It counts toward the
  client-side output stop, because it is billed as output. The stream stops when the chunk count,
  or the conservative estimate of answer plus reasoning text, exceeds `max_tokens`. After a
  client-side stop, usage is `unavailable`, so the full reservation is kept.
- **Strict stream completion.** A stream must end with `[DONE]` after a finish reason:
  - no `[DONE]` → `network` error;
  - an unknown or missing finish reason → `server` error;
  - a malformed chunk or an in-stream error object → error.

  A usage event always comes first, so settlement sees whatever usage arrived.

- **`health()`** contacts the provider only when the gate's policy enables it, that is, with
  `cloud.enabled: true` and a key set. It sends no user data (`GET /models`).
- **Boundary rule.** `tests/boundaries.test.ts` allows `.authorizeForProvider(` only in
  `src/providers/ollama.ts` and `src/providers/chat-completions.ts`. A future provider must go
  through a reviewed engine.

**Not wired.** Nothing in AMOS constructs these providers yet. The router (phase 7) will, and a
cloud provider will still receive nothing unless `cloud.enabled` is true and the budget has room.

**Unverified assumptions, for phase 6:**

- the exact error codes and statuses;
- that `max_tokens` bounds reasoning output (ADR-035 residual risk);
- that `stream_options.include_usage` yields a final usage chunk;
- whether Qwen3 models need `enable_thinking` (AMOS sends none);
- that `completion_tokens` includes reasoning tokens.

**Deferred:**

- **Releasing a reservation whose token was never spent.** This happens, for example, if the gate
  refuses after the reservation. Today such a reservation is kept, which is the safe direction.
  Releasing it needs a new settlement basis (migration 4).
- retries and the circuit breaker (phase 7);
- real-API confirmation (phase 6);
- tools and structured output (later milestones).

**Phase 4 follow-through review (2026-12-05).** I re-read the phase 4 engine against the mission's
list. Only one code change resulted (the over-limit settlement above). Policy is unchanged.

- **Ceilings.** $0.05 per task, $0.10 per day and $2.00 per month; 8,000 input and 1,500 output
  tokens; cloud off by default. All unchanged. **Whether limits may only be lowered (P8) remains
  an unresolved owner decision.** The implementation is preserved as it is.
- **Guard bypass.** A future provider cannot skip the reservation. The gate refuses a cloud body
  without a genuine, unused token. The new boundary rule limits `authorizeForProvider` to reviewed
  engines. `cloud-guard.test.ts` checks both real providers through the guard.
- **Estimator.** Still uncalibrated. Phase 6 should compare its estimates with reported counts.
  The 20% margin is the only protection against an underestimate.
- **Conservative accounting.** Unknown usage keeps the full reservation. Partial or invalid usage
  is treated as unknown. Prompt-cache discounts are ignored. Reported over-limit output is booked
  as an overrun.
- **Recovery across processes.** It is pid-based and not wired to startup. Pid reuse can make a
  dead request look alive, which keeps its reservation (the safe direction). Wiring waits for the
  phase 8 single-instance lock.
- **Budget reset.** Deleting the database or changing `AMOS_DATA_DIR` still resets the budget.
  This is accepted for M1, with the provider console limit as the backstop. Any stronger remedy
  is an owner decision.
- **Clock anomalies.** A backwards clock fails closed (`budget_clock`). A corrected forward jump
  pauses cloud use until real time catches up (Q-7, no remedy in M1).
- **Ollama output limit.** The estimator-based stop can end a local answer early (P13; local, no
  money). Over-limit reported output from Ollama is an error. Still an owner question.

## ADR-040 Phase 6 preparation: thinking off, verified prices, smoke harness — adopted (2026-12-05)

The owner authorised phase 6 (real, budgeted requests) on 2026-12-05, within the existing limits:
$0.05 per task, $0.10 per day and $2.00 per month; 8,000 input and 1,500 output tokens; no retries
or fallback. **No real request has been made yet.** On the dev PC there is no AMOS config
directory, no `secrets.env` and no key in the environment, so the connection steps wait for the
owner (runbook: [PHASE6_CLOUD_SMOKE.md](PHASE6_CLOUD_SMOKE.md)).

**Official documentation, read 2026-12-05** (provider pages only; the price tables were checked
directly on the pages):

- **DeepSeek.** Source: `api-docs.deepseek.com` (Models & Pricing, Chat Completions, Thinking
  Mode, Error Codes). No last-updated date is shown.
  - Base URL `https://api.deepseek.com`, `POST /chat/completions`, `Authorization: Bearer`.
  - Models are `deepseek-flash` (DeepSeek-V4.1-Flash-1017) and `deepseek-v4-pro`. `deepseek-chat`
    is no longer listed.
  - Thinking is **on by default** and is turned off with `{"thinking": {"type": "disabled"}}`.
  - `deepseek-flash`, per 1M tokens, peak / off-peak:
    - input (cache miss) $0.30 / $0.15;
    - input (cache hit) $0.006 / $0.003;
    - output $1.20 / $0.60.
    - Peak hours are 01:00–04:00 and 06:00–10:00 UTC, Monday to Friday.
  - The page states no effective date.
- **Model Studio.** Source: `alibabacloud.com/help/en/model-studio/` (OpenAI compatibility, last
  updated 2026-11-24; model pricing, 2026-12-05; deep thinking, 2026-12-04; error codes,
  2026-12-03; API keys, 2026-12-03).
  - Keys are region-specific.
  - The International (Singapore) base URL is the workspace domain
    `https://{WorkspaceId}.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1`. The legacy
    `https://dashscope-intl.aliyuncs.com/compatible-mode/v1` "remains available".
  - `qwen-flash` (International):
    - $0.05 input and $0.40 output per 1M tokens, for requests of 0–256K input tokens;
    - hybrid thinking, off by default; turned off explicitly with `enable_thinking: false`.
  - Prices differ by region, so the configured price must match the key's region.

**Decisions:**

1. **Thinking is always off** (dialect `requestExtras`, written before the core fields so they
   cannot be overridden). Neither provider documents that `max_tokens` bounds reasoning tokens,
   and DeepSeek's thinking-mode default output is 64K tokens (about $0.077 at peak), above the
   $0.05 task cap. A request whose worst case cannot be priced is not sent.
2. **Prices** in config are the **higher** (peak, cache-miss) rates. The effective date is the
   date they were read (2026-12-05). Settlement can only over-charge off-peak and cache-hit
   requests. If a provider changes prices, the owner must add a new dated entry; there is no
   staleness warning (Q-3).
3. **`scripts/cloud-smoke.ts`** is the only way phase 6 sends:
   - one provider and one request per run;
   - `--real` is required to send;
   - fixed public prompts, with `maxOutputTokens` of 16 or 8;
   - the real config, SecretStore, egress gate, guard and ledger;
   - the key is never printed, and the database and logs are checked for it afterwards.
   - `plan` and `offline-checks` never use the network.
4. **What runs only against fakes:** timeout, cancellation, oversized and malformed responses
   are covered by the fake-server suites (ADR-039), not by deliberately failing real requests.
   The real checks are one completion, one output-limit request (8 tokens) and one bad-key
   request per provider. The bad-key request is free at the provider, but its reservation stays
   booked as unverified.

**Found while preparing (not changed):** a privacy refusal (`local_only` data for a cloud
provider) reserves and sends nothing, but leaves the task `running`. ADR-038 says refusals at
steps 1–6 fail the task. Whether a privacy refusal should fail the task, or let the phase 7 router
try a local model, is left to phase 7.

**First real DeepSeek request (2026-12-05 09:35 UTC, owner-authorised).** This was one
`scripts/cloud-smoke.ts complete` request:

- `deepseek-flash`, `https://api.deepseek.com`;
- thinking disabled;
- `max_tokens` 16;
- fixed public prompt.

Before sending, the official price page was re-read (unchanged), the key's presence and format were
checked without showing it, and `plan` and `offline-checks` passed with 0 network requests.

**Result: HTTP 402 Insufficient Balance.** The key was accepted (not 401), but the account has no
credit, so no completion was generated and **DeepSeek is not yet connected**.

- AMOS mapped the 402 to `quota`, with a sanitised message.
- No usage was reported. The guard reserved $0.001814 before egress (44 conservative input tokens
  plus 1,500 output tokens at the configured peak price) and settled it as `unverified`, keeping
  the full reservation (ADR-038).
- The budget left is $0.098186 today and $1.998186 this month.
- There was 1 request and no retry.
- Cloud was turned off again in the same command. A later `--real` run was refused with
  `cloud_disabled` and no ledger row.
- The key was not found in the 132 tracked files, the Git history, the config, the database or
  the logs.

Next step: the owner adds credit, then exactly one `complete` request again.

**Model Studio: China (Beijing) chosen (owner, 2026-12-05).** The owner's existing Aliyun account
(China site) is used, so the region is China (Beijing) instead of International. Official sources,
read 2026-12-05:

- **Endpoint.** The OpenAI-compatible DashScope domain
  `https://dashscope.aliyuncs.com/compatible-mode/v1`. It accepts a key from any Beijing workspace
  (Base URL overview, updated 2026-10-11). The workspace domain
  `https://{WorkspaceId}.cn-beijing.maas.aliyuncs.com/compatible-mode/v1` is an alternative. Keys
  are region-specific.
- **Model.** `qwen-flash` is listed for China (Beijing) (equivalent to `qwen-flash-2025-07-28`).
  Thinking is hybrid and off by default. AMOS sends `enable_thinking: false` anyway.
- **Price.** Thinking and non-thinking modes cost the same:
  - `help.aliyun.com/zh/model-studio/model-pricing` (updated 2026-12-04): ¥0.15 input and ¥1.50
    output per 1M tokens, 0–128K input tier, no free quota;
  - the international page's China (Beijing) tab: $0.022 / $0.216.
- **Configured price.** The account is billed in CNY and AMOS budgets in USD. The price is
  converted at a deliberately unfavourable 6.0 CNY per USD and rounded up to **$0.03 input /
  $0.25 output**, so AMOS over-estimates every request. The worst-case reservation is $0.000377.
  The USD ceilings are AMOS's own estimate; the real bill is in CNY.
- **No code change.** The provider takes the region from `baseUrl`, and the existing Model Studio
  dialect and error-code tables apply.
- **Offline checks** (`plan` and `offline-checks` for `qwen`) passed with 0 network requests while
  the key was still missing. No real Model Studio request has been made; the first one waits for
  the owner's explicit authorisation.
