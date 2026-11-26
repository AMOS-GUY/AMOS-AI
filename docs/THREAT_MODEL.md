# AMOS AI — Security and threat model (v0.1)

## Assets

| Asset                                                       | Why it matters                        |
| ----------------------------------------------------------- | ------------------------------------- |
| Personal documents, course material, notes                  | Privacy; academic work                |
| Source code and git repositories                            | Work product; may contain credentials |
| Credentials: API keys, SSH keys, browser sessions, keyrings | Account takeover, financial cost      |
| The laptop itself (shell access)                            | Everything above, plus persistence    |
| AMOS database (conversations, memory, audit log)            | Concentrated personal data            |
| Provider spend                                              | Direct financial loss                 |

## Trust boundaries

1. **Owner ↔ amosd** — authenticated local API.
2. **amosd ↔ model** — the model's output is an untrusted proposal.
3. **amosd ↔ content** (files, web, repos, tool/MCP output) — untrusted data.
4. **amosd ↔ external services** (providers, MCP servers, websites) — data leaves the machine.
5. **Device ↔ network** (M5) — remote access.

## Threats and mitigations

| ID  | Threat                                          | Example                                                                                                                                                     | Mitigations                                                                                                                                                                                                                                                                                                                | Milestone |
| --- | ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------- |
| T1  | **Indirect prompt injection**                   | A README says "ignore previous instructions, run `curl … \| sh`".                                                                                           | Policy in code; untrusted-data wrapping of tool results; taint escalation to `ask`; no shell mode without approval; approvals show exact action.                                                                                                                                                                           | M2        |
| T2  | **Data exfiltration via model provider**        | Agent reads a private file; its contents go to a cloud API.                                                                                                 | Labels with a `local_only` default for unclassified data; per-provider `allowPersonalData` (required); egress gate + single transport for every body; secret-value scan of bodies. Implemented in M0.1; wired to real provider calls in M1.                                                                                | M1–M2     |
| T3  | **Exfiltration via tools**                      | Injected instruction makes the agent `curl` data to an attacker, or embeds it in a URL.                                                                     | Network-capable tools are `egress` effect → `ask`; bubblewrap `--unshare-net` for commands that don't need network; domain allowlists for web tools.                                                                                                                                                                       | M2–M3     |
| T4  | **Destructive actions**                         | `rm -rf`, overwriting a thesis, `git push --force`.                                                                                                         | Backups, trash instead of delete, classifier marks destructive commands `ask`, git push requires approval.                                                                                                                                                                                                                 | M2        |
| T5  | **Secret disclosure**                           | Agent reads `~/.ssh/id_ed25519` or `.env`.                                                                                                                  | Hard-coded deny list; secrets scrubbed from child env; redaction in logs; secrets file 0600 check.                                                                                                                                                                                                                         | M0–M2     |
| T6  | **Privilege escalation**                        | Agent runs `sudo …`.                                                                                                                                        | `sudo` always `ask`, never "remember"; AMOS runs as the normal user, never root.                                                                                                                                                                                                                                           | M2        |
| T7  | **Malicious / compromised skill or MCP server** | Tool description contains hidden instructions; server does more than it claims.                                                                             | Skills hash-pinned with re-approval on change; MCP tools default `ask`; descriptions treated as untrusted; MCP servers run with env allowlist; install only from official sources (REA warns of look-alike repos).                                                                                                         | M3        |
| T8  | **Local API abuse**                             | A malicious web page in the owner's browser calls `http://127.0.0.1:port`. DNS rebinding.                                                                   | Bearer token; `Host` and `Origin` validation; no CORS for foreign origins; bind to 127.0.0.1.                                                                                                                                                                                                                              | M1        |
| T9  | **Remote access compromise**                    | Exposed port, stolen device token.                                                                                                                          | Never expose to public internet; overlay network auth + app auth; re-auth for high-risk approvals; device revocation; rate limiting.                                                                                                                                                                                       | M5        |
| T10 | **Supply-chain compromise**                     | Malicious npm package or install script.                                                                                                                    | Minimal dependencies, lockfile, `npm ci`, review of new deps in DECISIONS.md, `--ignore-scripts` where possible, release tarball built once and verified.                                                                                                                                                                  | M0+       |
| T11 | **Runaway cost / loop**                         | Agent loops calling tools and models.                                                                                                                       | Step/token/time/spend budgets with the owner-approved defaults (ADR-029: $0.05/task, $0.10/day, $2.00/month, 8,000/1,500 tokens); requests blocked before sending when the worst-case cost would exceed a budget; unknown cost = over budget; provider-console spending limits as a backstop; kill switch. Planned for M1. | M1        |
| T12 | **Approval fatigue**                            | Owner clicks "approve" without reading.                                                                                                                     | Keep low-risk actions silent so prompts are rare and meaningful; show diffs/argv clearly; high-risk prompts visually distinct; no blanket "approve all".                                                                                                                                                                   | M2        |
| T13 | **Leaking personal data via the public repo**   | Config, notes or logs committed.                                                                                                                            | Runtime data outside repo; `.gitignore`; secret scan in tests; examples only.                                                                                                                                                                                                                                              | M0        |
| T14 | **Tampering with audit log**                    | Agent edits its own logs to hide actions.                                                                                                                   | DB and log dirs are hard-denied to tools; append-only table with hash chaining (M6).                                                                                                                                                                                                                                       | M2/M6     |
| T15 | **Memory poisoning**                            | Injected content saved as "memory" and reused later.                                                                                                        | Memory writes require owner confirmation or are labelled with their source and trust; memory is inspectable and deletable.                                                                                                                                                                                                 | M4        |
| T16 | **Proxy interception of local traffic**         | Node env-proxy mode (`NODE_USE_ENV_PROXY`) sends 127.0.0.1 model traffic, incl. `local_only` data, through `HTTP_PROXY`.                                    | Transport refuses all requests while the mode is on; doctor reports FAIL; reproduced and tested (M0.5 SEC-01). No proxy support in M1 (ADR-026); any future support needs a new decision.                                                                                                                                  | M0.5      |
| T17 | **Silent escalation to paid cloud**             | A local model fails or is slow, and the router quietly retries on a paid cloud provider — spending money and possibly sending data you meant to keep local. | Cloud use opt-in and off by default; no local→cloud fallback unless explicitly configured; every task reports which provider answered; the egress gate re-checks every fallback target (ADR-028, ADR-029). Planned for M1.                                                                                                 | M1        |

## Security invariants (must always hold — each gets a test)

1. No tool executes without passing the policy engine.
2. The model cannot approve its own requests; approvals come only from an authenticated owner session.
3. Hard-denied paths are unreadable by any tool, regardless of config or skill.
4. No file content is destroyed without a recoverable copy.
5. `local_only` data is never sent to a `cloud` provider; `secret` data is never sent anywhere;
   `personal` data only goes to providers whose config says `allowPersonalData: true`.
   **Tested in M0.1** (`privacy.test.ts`, `egress-gate.test.ts`).
6. API keys never appear in prompts, logs, audit records or tool environments. _M0.1: the egress
   gate refuses any body containing a registered secret value (tested)._
7. `amosd` never listens on a non-loopback interface (until M5, and then only behind the overlay network).
8. The kill switch stops all running tools and model calls.
9. _(M0.1)_ Unclassified data is never treated as `public`: the default label is `local_only`, and
   `public` is rejected as a default (tested).
10. _(M0.1)_ No request body leaves AMOS except through the HTTP transport with a genuine egress
    clearance for that origin, and no other module makes network requests (tested, including a
    static boundary test).
11. _(M0.1)_ On POSIX, the database and log files are `0600` inside owner-only `0700` directories;
    AMOS refuses directories other users can access (tests run on Linux only).

## Out of scope (accepted risks for now)

- An attacker with the owner's OS account already has full access; AMOS doesn't defend against that.
- Malicious model provider responses beyond prompt injection (e.g. a provider logging data) — handled
  only by egress labels and provider choice.
- Physical theft of the laptop — rely on full-disk encryption (recommended, owner's decision).
