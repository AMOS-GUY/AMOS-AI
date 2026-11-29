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
addon). Not yet verified on Linux.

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

**Remaining technical ambiguities** (your call when M1 reaches budgets):

- **Day/month boundary time zone.** Recommended: the laptop's local time zone.
- **Over-long input.** When a request would exceed 8,000 input tokens, should AMOS trim older
  history or refuse? Recommended: trim the oldest turns, and refuse if the current message alone
  is too long.
- **Estimate safety margin.** The estimator's margin is unmeasured, since local tokenizers aren't
  available for every provider. Recommended: a configurable multiplier, starting at 1.25.

Known limitations, documented rather than hidden:

- Token estimates before a request are approximate, and Chinese text has a very different
  tokens-per-character ratio from English.
- Providers may bill cached input, reasoning tokens or minimum charges differently from the simple
  model.
- Cloud providers may price in a currency other than USD. You convert when entering the USD price,
  so exchange-rate drift is not tracked.
- An 8,000-token context and a 1,500-token output limit can truncate reasoning-heavy answers.

## ADR-030 Local IPC between `amos` and `amosd`: required security properties — adopted (2026-11-29)

**Established transport:** HTTP + SSE via `node:http` (ARCHITECTURE §3, ADR-024). **Not yet
decided:** whether it listens on loopback TCP (`127.0.0.1`, already schema-enforced in
`server.host`) or on a Unix domain socket, which `node:http` supports with the same code.

| Option                                                   | For                                                                                         | Against                                                                                                              |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Unix domain socket in the private `0700` state directory | Other local users cannot even connect (file permissions); no port; no DNS-rebinding surface | Linux/macOS only, so Windows development needs the TCP variant                                                       |
| Loopback TCP                                             | Works everywhere                                                                            | Any local process or user can connect, so everything rests on the token; browsers can reach it (DNS rebinding, CSRF) |

**Recommendation:** a Unix socket on Linux/macOS, with loopback TCP only as the Windows development
fallback. To be decided before the daemon is built (M1_LAUNCH_GATE, T-1).

Required properties, whichever transport:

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
