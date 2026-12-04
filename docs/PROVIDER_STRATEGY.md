# Provider strategy for M1 (2026-11-21, owner decisions added 2026-11-26)

A recommendation based on the laptop's actual connectivity probe ([LINUX_VALIDATION.md](LINUX_VALIDATION.md))
and the code that exists after M0.5. No API keys were created and no authenticated request was
made, so everything below about _authenticated_ use is unverified.

> **Owner-approved 2026-11-26:**
>
> - the provider set — DeepSeek, Alibaba Model Studio (Qwen) and Ollama (ADR-027);
> - no proxy support in M1 (ADR-026);
> - the ultra-budget policy (ADR-029).
>
> **Owner-approved 2026-11-29:**
>
> - **C2:** a shared provider interface with **separate implementations** per provider (ADR-027).
>   This supersedes the earlier one-adapter proposal (ADR-005).
> - **C3:** budget definitions — token limits per request, money limits cumulative (ADR-029).
>
> Still a recommendation: the validation order below. Nothing in this document is implemented yet.

## Connectivity profile (laptop, no VPN)

| Endpoint                              | Result  | What it does and doesn't prove                                                                                            |
| ------------------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------- |
| DeepSeek API                          | 401     | Reachable and TLS works; authenticated use, latency under load and model list unverified                                  |
| Alibaba Model Studio (China region)   | 401     | Same                                                                                                                      |
| Alibaba Model Studio (international)  | 401     | Same; the account region decides which endpoint applies                                                                   |
| Local Ollama                          | 200     | Running and reachable on loopback                                                                                         |
| Ollama registry                       | 404     | Answers; model pulls likely work (unverified)                                                                             |
| ModelScope                            | 302     | Answers; an alternative source for model files                                                                            |
| Hugging Face                          | timeout | Not usable directly; don't depend on it                                                                                   |
| Anthropic API                         | 403     | Answers but denies access from this network. Not a usable provider here; AMOS does not route around regional restrictions |
| npm / npmmirror / GitHub / nodejs.org | 200     | Development and updates work directly                                                                                     |
| pypi.org                              | timeout | Use the TUNA mirror for Python workers (M4)                                                                               |
| TUNA PyPI mirror                      | 200     | Works                                                                                                                     |
| Tailscale control                     | 302     | Answers; relevant for M5 only                                                                                             |

Consequence for proxy support (D8): every endpoint M1 needs is reachable **directly**. Combined with
SEC-01 (Node's env-proxy mode would route local-model traffic through a proxy), **no proxy
support in M1** was recommended and is now owner-approved (ADR-026).

## Recommendation

**One interface, three implementations (C2).** DeepSeek, Model Studio's compatible mode and Ollama
all _offer_ an OpenAI-style chat API, but AMOS does not assume they behave identically: streaming,
tool calling, usage reporting, errors, model names and limits can differ. Each gets its own
implementation behind the shared provider interface (ADR-027). The recommended order for building
and validating them:

1. **Local Ollama first, as the development and privacy baseline.**
   - Why: no key, no cost, deterministic test target, works in offline mode, and it is the only
     provider that may receive `local_only` data. Unclassified data is `local_only` by default, so
     Ollama is the only provider that can see it without you relabelling anything.
   - Limits: an 11th-gen i7 with 16 GB and no GPU runs roughly 3–8B quantised models at a few
     tokens per second. That figure is an expectation, not measured. Tool calling with small models
     is unreliable. Measure tokens/s and RAM in M1's smoke test before promising anything.
2. **DeepSeek as the first cloud provider.**
   - Why: reachable, OpenAI-compatible, documented tool calling (verify in M1), and a small API
     surface.
   - Needs: your account and key, and your choice of `privacy.allowPersonalData` for it.
3. **Alibaba Model Studio as the second cloud provider** (fallback).
   - Why: reachable in both regions, and it offers Qwen models. It gets its own implementation;
     differences from DeepSeek are established in M1, not assumed.
   - Endpoint: choose the one matching your account region (China region:
     `dashscope.aliyuncs.com/compatible-mode/v1`; confirm with your account).

If you only have a Model Studio account, swap 2 and 3; nothing in the design depends on the order.

## Provider abstraction requirements (for M1)

The code M0.1/M0.5 already provides fixes the shape:

```text
labelled items ──▶ runtime.egress.authorizeForProvider(providerId, items, build)
                        │  label check, provider policy, secret scan → EgressClearance
                        ▼
                   httpClientFromConfig(config).request({ url, body: clearance, signal })
                        │  timeouts, offline, no redirects, env-proxy refusal
                        ▼
                   provider implementation parses the stream → StreamEvent (ARCHITECTURE §8)
```

Each provider implementation must:

- build bodies only from `contents` (SEC-07);
- read the key with `SecretStore.require(apiKeyEnv)` and send it only in `Authorization`;
- never put data in URLs;
- map HTTP and stream errors to `ProviderErrorKind`;
- accumulate tool-call fragments until complete;
- strip reasoning output from history;
- declare its capabilities explicitly (streaming, tool calling, structured output, limits) and report
  usage, marked provider-reported or estimated;
- express the 1,500-token output limit in its own request parameter, and stop a stream client-side
  if the provider ignores it.

What varies between providers is **configuration**: `baseUrl`, `apiKeyEnv`, `location`, `privacy` and
`models`. What varies between provider _protocols_ is **code**, one module each.

## Capability metadata (implemented in M1a phase 1)

- **Data only.** Capabilities come from data: the shipped `config/model-defaults.yaml`, or your
  `config.yaml` entry, which replaces the default for that model entirely. Provider implementations
  do not declare their own capabilities.
- **Defaults are conservative.** Absent fields are off (`streaming`, `toolCalling`,
  `structuredOutput` default to `none`).
- **Shipped entries are `provisional`:**
  - `deepseek/deepseek-chat`, `model-studio/qwen-plus`: 8,000 context / 1,500 output, no
    features;
  - `ollama/qwen2.5:7b`: 2,048 context, because Ollama's default context is small.

  An entry becomes `verified` only with a `verifiedOn` date, after real evidence (phase 6).

- **No prices**, ever, in the defaults file; a test enforces it.
- **Selection only.** `selectModels` / `meetsRequirements` filter candidates. They never authorise
  anything; the egress gate decides from provider policy alone.

## Provider interface (implemented in M1a phase 1, `src/core/provider.ts`)

`ModelProvider` has:

- `id` and `kind` (`ollama` | `deepseek` | `model-studio`);
- `complete(request)`;
- an optional `stream(request)`;
- `health(signal)`.

`ProviderRequest` carries the model, messages each with a role and a **privacy label**, an
**explicit `maxOutputTokens`**, and an `AbortSignal`. `assertValidProviderRequest` rejects
anything malformed.

Responses carry `Usage` with origin:

| Origin        | Meaning                                          |
| ------------- | ------------------------------------------------ |
| `reported`    | From the provider; authoritative for settlement  |
| `estimated`   | Computed by AMOS                                 |
| `unavailable` | No counts; settlement keeps the full reservation |

A stream is any number of text deltas, at most one usage event, then exactly one terminal `done`
or `error` (`assertValidStreamSequence`). Health is `ok` | `degraded` | `unavailable`, with a
UTC timestamp.

**Implementations:**

- **Ollama:** `src/providers/ollama.ts`, M1a phase 2 (ADR-036). Native API, local-only, no
  retries or fallback. Verified against a fake server, and against a real Ollama 0.23.1 with
  `qwen2.5:7b` on the laptop (2026-12-03, 7/7 checks). The context window (`num_ctx`) is not
  enforced, and the provisional value is unverified.
- **DeepSeek, Model Studio:** `src/providers/deepseek.ts` and `model-studio.ts`, M1a phase 5
  (ADR-039). A shared chat-completions engine (`chat-completions.ts`) is combined with a
  per-provider dialect for error codes and finish reasons. Both are cloud-only and need a budget
  reservation token. They make no retries and no fallback, never return reasoning text, and use
  strict usage reporting. **Verified only against fake servers.** No real request has been made.
  Every API detail they rely on is a documented assumption for phase 6 to confirm. Nothing in AMOS
  constructs them until the router (phase 7).

## Offline mode

`network.offline: true` (or `AMOS_OFFLINE=1`) already makes the transport refuse every non-loopback
request (tested). In M1:

- The router skips cloud providers up front with a clear message, rather than failing request by
  request.
- Local Ollama keeps working.
- If no local model is configured, a task fails immediately with "offline and no local provider".

## Connectivity failures

- **Error kinds:** the transport already separates `NETWORK_TIMEOUT` (with `phase`),
  `NETWORK_CANCELLED`, `NETWORK_OFFLINE` and `NETWORK` (with the errno code).
- **Retry:** only `network`, `timeout`, `rate_limited`, `server` and `unavailable`
  (`isRetryableProviderError`), only before the first streamed byte, with backoff and jitter, and
  honouring `Retry-After`.
- **Circuit breaker:** per provider, so that after N consecutive failures it is skipped for a
  cool-down. Useful when a route degrades, which is common on this network.
- **Timeouts:** defaults are 60 s headers, 120 s idle and 600 s total. Local CPU models may need
  longer headers/idle timeouts for long prompts; measure in M1.

## Provider switching and fallback

- Profiles are ordered lists of `provider/model` (ARCHITECTURE §8).
- A fallback is a **new egress decision**: the next provider gets its own
  `authorizeForProvider` call. Data that one provider may receive is never sent to another one that
  may not.
- Never fall back silently: the task records and reports which provider answered.
- **Never from local to paid cloud without explicit configuration** (ADR-029 rule 2). Cloud
  fallback is off by default; with it off, a local failure fails the task.
- Switching providers by hand mid-conversation re-renders history from the vendor-neutral store,
  not from foreign tool-call ids.

## Usage and spending controls (owner-approved policy, ADR-029, definitions per C3)

| Limit                                          |              Default (configurable) |
| ---------------------------------------------- | ----------------------------------: |
| Maximum context per **model request**          |                        8,000 tokens |
| Maximum generated output per **model request** |                        1,500 tokens |
| Cloud spending per AMOS task (**cumulative**)  |                               $0.05 |
| Cloud spending per day (cumulative)            |                               $0.10 |
| Cloud spending per calendar month (cumulative) |                               $2.00 |
| Cloud usage                                    |                              Opt-in |
| Local inference                                |                           Preferred |
| Token limits                                   |                     Local and cloud |
| Prices                                         | USD, with an effective / as-of date |

Planned enforcement (M1; nothing is implemented yet):

- **Usage ledger.** Every model call writes a row:
  - provider and model;
  - input/output tokens, provider-reported or else estimated and flagged;
  - latency and outcome;
  - cost at each level available: estimated, usage-reported.
- **Cloud is off by default.** It needs an explicit opt-in setting; configuring a provider alone is
  not enough.
- **Reserve, then settle.** Before each cloud request, AMOS reserves its worst-case cost. That is the
  conservatively estimated input tokens plus the full 1,500 output tokens, multiplied by your
  configured price.
  - The reservation must fit the remaining **task**, **day** and **month** budgets together. If it
    doesn't, the request is not sent and the task ends `failed` with reason `budget`.
  - Reservations are atomic, so concurrent requests cannot both use the same remainder.
  - After the response, the reservation is replaced by the cost from provider-reported usage.
  - With no reported usage, the full reservation stays booked and is marked "unverified".
- **The $0.05 is per task, not per call.** It is the total of all cloud requests in one task,
  including retries. Daily and monthly budgets add up the same way.
- **No bypass:**
  - each retry is a new reservation;
  - a failed attempt keeps its reservation unless usage is reported;
  - streams are capped by the output limit and stopped client-side if a provider ignores it;
  - a follow-up message is a new task, but uses the same daily and monthly budgets.
- **Unknown price = no request.** A cloud model without a configured USD price and date is never
  called.
- **Three levels of cost truth:**
  - estimated (before the request);
  - usage-reported (provider tokens × your price);
  - billed (the provider console).

  AMOS enforces on the first two and never presents them as billing.

- **Rate limits.** Respect `429` with `Retry-After`; the circuit breaker prevents hammering.
- **Script-aware estimates.** Chinese text uses far more tokens per character than English, and the
  estimate uses a **20%** safety margin (ADR-035). The margin only ever makes limits stricter.

Limitations:

- Estimates can differ from the provider's bill (cached input, reasoning tokens, rounding,
  currency).
- The 8,000/1,500 limits can truncate long or reasoning-heavy answers.
- **Set a spending limit or a small prepaid balance in each provider's console as well**, where the
  provider offers it. AMOS's budget is a second line of defence.

## Deferred

| Deferred                                  | Reason                                                                   |
| ----------------------------------------- | ------------------------------------------------------------------------ |
| Anthropic                                 | 403 from this network; enable only where the service is available to you |
| OpenAI, Gemini and others                 | not probed; nothing in the design needs them                             |
| Hugging Face downloads                    | timeout; use the Ollama registry or ModelScope                           |
| Embedding providers                       | M4                                                                       |
| Vision, audio                             | not needed for M1                                                        |
| Automatic cost-based routing              | needs real usage data first                                              |
| Proxy support                             | ADR-026; keep the SEC-01 fail-closed rule                                |
| Capability auto-detection by test prompts | costs tokens; only with explicit consent                                 |

## Owner decisions

Decided 2026-11-26:

- the provider set (ADR-027);
- no proxy in M1 (ADR-026);
- the budget defaults (ADR-029);
- the privacy policy (ADR-028).

Decided 2026-11-29:

- **C2:** separate provider implementations behind a shared interface (ADR-027; ADR-005
  superseded).
- **C3:** token limits per request, money limits cumulative, USD prices with a date (ADR-029).

Still open:

1. Configuration before testing:
   - which cloud account(s) you use;
   - `privacy.allowPersonalData` per provider (`false` keeps it to `public` data only);
   - USD prices with a date per cloud model;
   - which local model to pull into Ollama (size vs speed on 16 GB).
