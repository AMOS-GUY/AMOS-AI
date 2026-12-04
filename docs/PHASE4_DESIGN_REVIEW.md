# AMOS AI — Phase 4 (Budget and Usage) Design Review

_Adversarial review of the Phase 4 plan proposed on 2026-12-04, before any implementation. Prepared
2026-12-04 while the owner was offline. Nothing in this document is implemented or approved._

**Labels used throughout**

| Label           | Meaning                                                                                 |
| --------------- | --------------------------------------------------------------------------------------- |
| **[Approved]**  | An existing owner decision, with its ADR. This review does not change it.               |
| **[Verified]**  | A fact checked in this review: from the source, from CI, or by a check script that ran. |
| **[Finding]**   | A technical problem or risk found in this review.                                       |
| **[Recommend]** | A recommendation from this review. Not adopted until the owner approves it.             |
| **[Owner]**     | A question only the owner can decide.                                                   |
| **[Proposed]**  | A test that was designed here but **not** written or run in the project.                |

"The plan" means the 15-section Phase 4 plan and its decisions P1–P18, delivered on 2026-12-04.

---

## 1. Executive summary

The plan's core accounting model is sound. Independent checks support it:

- integer micro-USD;
- a worst-case reservation inside one `BEGIN IMMEDIATE` transaction;
- settlement by a signed difference in an append-only ledger;
- `UNIQUE(request_id, kind)`;
- unverified settlement for unknown outcomes;
- restart recovery that keeps the charge.

**[Verified]** Two scripts in a scratch directory, outside the repository, used no project code and
no dependencies. They found no case where a reservation was admitted over any limit:

- 78 arithmetic checks and 200,000 random rounding cases;
- 16,000 random ledger operations against an independent model, with a fixed seed;
- an 8-process race on one SQLite file;
- a simulated crash and recovery.

The same scripts showed that the obvious wrong implementation does overspend. Reading the totals
outside the write transaction let 8 processes reach $0.12 and $0.126 against the $0.10 day limit, in
two runs. So the planned race test can catch that mistake.

The review found **ten defects or gaps (D1–D10) in the plan**. None of them is in existing code.
Three should be fixed in the plan before implementation starts:

1. **D1:** budget enforcement is not structurally bound to the transport. Privacy is: the gate's
   clearance is unforgeable and the transport requires it. Nothing makes a cloud send require a live
   reservation. A Phase 5 provider could send without reserving.
2. **D2:** the output limit is not tied to the reservation. The reservation assumes 1,500 output
   tokens, but nothing stops a request from asking a provider for more, which would make the overrun
   unbounded.
3. **D3:** restart recovery settles _every_ in-flight request. That is correct only while no other
   process is working on the same database. The storage layer has no single-instance lock; the daemon
   lock is Phase 8.

**Decisions:** of the 18 decisions, 6 are sound and ready, 9 need clarification, 2 need revision
(P8 and P13), and 1 cannot be validated without tokenizer evidence (P5). None was found unsafe as a
money rule. P8 is stricter than ADR-029 says ("all configurable"), so it needs an explicit owner
decision.

**Repository state:** `main` = `origin/main` = `19b474f`, and the tree is clean apart from this
report. **The latest CI run, on `19b474f`, failed on Windows:** a storage test that depends on disk
sync speed took 5.6 s against a 5 s timeout. That commit changed documentation only, and the same
test passed in the two previous runs (1.4 s and 2.8 s). The test is flaky; Phase 3 is not broken. It
still needs fixing (see D9 and section 2).

**Readiness:** ready to implement once the owner answers section 15. D1–D3 should be folded into the
plan first. Nothing here needs a new dependency, a schema change to existing tables, or a change to
an approved limit.

---

## 2. Verified repository state

| Item                    | Result                                                                                                                                                                                                                                                               |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Branch / commit         | `main` at `19b474f5` ("docs(status): replace stale 6c1999d laptop notes; record CI for 9b8be20") **[Verified]**                                                                                                                                                      |
| Working tree            | Clean before this review. Afterwards, only `docs/PHASE4_DESIGN_REVIEW.md` is new, and it is untracked **[Verified]**                                                                                                                                                 |
| Sync                    | `git fetch` done; `origin/main` = `19b474f5`; 0 ahead and 0 behind **[Verified]**                                                                                                                                                                                    |
| Other branches          | `backup/phase2-docs-local` (local) and `origin/tmp/ollama-smoke-harness`: untouched **[Verified]**                                                                                                                                                                   |
| CI on `9b8be20`         | Run 47164567471: **success**. Ubuntu 417 passed / 1 skipped; Windows 394 passed / 24 skipped **[Verified]**                                                                                                                                                          |
| **CI on `19b474f`**     | Run **47165590284: failure**. Ubuntu passed. On Windows, `npm run check` failed with 1 test failed, 393 passed and 24 skipped, and the doctor step was skipped **[Verified]**                                                                                        |
| Failing test            | `src/storage/store.test.ts` › openStore › "refuses a damaged database before migrating or snapshotting it": `TestTimeoutError` at 5000 ms; it ran for 5,625 ms **[Verified]**                                                                                        |
| Same test, earlier runs | 1,355 ms (47164567471) and 2,763 ms (47134344846), both on Windows **[Verified]**                                                                                                                                                                                    |
| Cause (assessment)      | The test makes 300 separate auto-committed inserts (lines 58–59), each synced to disk because `synchronous = FULL`. Disk sync on the Windows runner varies widely. Only a docs file changed in `19b474f`, so this is timing variance, not a regression **[Finding]** |
| Phase 3 docs            | Closed in `9b8be20`; stale notes fixed in `19b474f` **[Verified]**                                                                                                                                                                                                   |
| Phase 4                 | Not started. No `src/budget/`, no migration 3, no budget config **[Verified]**                                                                                                                                                                                       |

**[Recommend] for the flaky test (not done here; this review changes no tests):**

- wrap the 300 setup inserts in one `transaction()`, or give that test an explicit longer timeout;
- re-run CI;
- record in STATUS.md that run 47165590284 failed on a timing flake and was not a regression.

Phase 4 tests that write through many separate transactions on Windows have the same risk (see
section 12, "platform notes").

---

## 3. Existing architecture audit

**[Verified]** from the source at `19b474f`:

| Component                                      | Fact                                                                                                                                                                                | Relevance to Phase 4                                                                                                           |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `EgressGate` (`src/core/egress-gate.ts`)       | A clearance is registered in a module-private `WeakSet`, holds the serialised body and is bound to the provider's origin. The transport sends only bodies with a genuine clearance. | The privacy check cannot be skipped by construction. **No equivalent exists for the budget (D1).**                             |
| `providerPolicies` (`src/config/providers.ts`) | `enabled: p.enabled`; there is no cloud opt-in switch.                                                                                                                              | An enabled cloud provider would pass the gate today. Nothing can call it yet (no cloud implementation).                        |
| `decideEgress` (`src/core/privacy.ts`)         | Disabled provider → deny. `public` → allow. `personal`/`local_only` need `allowPersonalData`. `local_only` needs `location: local`.                                                 | Matches ADR-028.                                                                                                               |
| `usageSchema` (`src/core/provider.ts`)         | `tokenCount = z.number().int().nonnegative()`, **with no upper bound**.                                                                                                             | `Number.isInteger(1e300)` is true, so absurd counts pass the schema (D5).                                                      |
| `ProviderRequest.maxOutputTokens`              | The contract only requires a positive integer. Model capabilities allow any `maxOutputTokens` ≤ `contextWindow`.                                                                    | Nothing limits a request to 1,500 output tokens (D2).                                                                          |
| Ollama (`src/providers/ollama.ts`)             | Client-side output stop at `chars > maxOutputTokens × 32` (`MAX_CHARS_PER_TOKEN = 32`). Usage counts as `reported` only when both counts are present.                               | ADR-035 asks for a stop at the conservative estimate. ADR-036 calls 32 provisional (P13).                                      |
| `transaction()` (`src/storage/sqlite.ts`)      | `BEGIN IMMEDIATE`; refuses async callbacks; **refuses nesting**.                                                                                                                    | P17 cannot call one `transaction()` inside another (D4).                                                                       |
| Connection                                     | WAL, `synchronous = FULL`, `busy_timeout = 5000`, foreign keys on.                                                                                                                  | Under contention, T1 waits up to 5 s and then fails closed.                                                                    |
| `markRunningInterrupted` (`recovery.ts`)       | One transaction, keyed on task status `running`.                                                                                                                                    | Request recovery must be keyed on request state instead (D4).                                                                  |
| `tasks.reason`, `task_events.reason`           | `CHECK` uses a pattern (`[a-z0-9_]`, 1–64 characters), not a list.                                                                                                                  | New reason codes need **no schema change** (supports P12).                                                                     |
| Foreign keys                                   | `task_events.task_id`, `messages` → `tasks`; no `ON DELETE` clauses, so deleting a referenced task fails.                                                                           | The ledger can reference `tasks` safely.                                                                                       |
| Config loader                                  | `yaml` 2.9.1 `parseDocument` with the default (YAML 1.2 core) schema. `2026-12-01` stays a **string**; `0.50` becomes the **number** `0.5`.                                         | Unquoted prices arrive as floats, so the schema must refuse numbers (section 7).                                               |
| Environment overrides (`src/config/env.ts`)    | Allowlist: `AMOS_LOG_LEVEL`, `AMOS_LOG_FILE`, `AMOS_OFFLINE`, `AMOS_PORT`, plus the path variables.                                                                                 | Budget and cloud cannot be changed by environment variable; keep it so (test). `AMOS_DATA_DIR` selects the ledger (section 9). |
| Single instance                                | No lock at the storage level. "Second instance refused" belongs to the daemon (ADR-030, Phase 8).                                                                                   | The recovery precondition (D3).                                                                                                |

---

## 4. Financial arithmetic review

Script: `arith.mjs`, run on Node v24.18.0 on Windows. **Result: 78/78 checks passed [Verified].** The
checks are listed below. Scratch paths are given in section 16.

### 4.1 Representation and units

| Quantity        | Unit                      | Type                                               |
| --------------- | ------------------------- | -------------------------------------------------- |
| Budget, amounts | µUSD (1 µUSD = $0.000001) | integer; JS `number` at rest, BigInt in arithmetic |
| Price           | µUSD per million tokens   | integer (equal to pico-USD per token)              |
| Limits          | $0.05 / $0.10 / $2.00     | 50,000 / 100,000 / 2,000,000 µUSD **[Verified]**   |

Conversions **[Verified]**:

- `"0.50"` per Mtok → 500,000 µUSD/Mtok, which is 5×10⁻⁷ $/token or 500,000 pUSD/token;
- `"0.000001"` → 1 µUSD/Mtok, the smallest price the format can express;
- `"1000"` → 10⁹ µUSD/Mtok.

### 4.2 Decimal-string parsing

The pattern `^\d+(\.\d{1,6})?$` with whole and fractional parts converted to BigInt is exact
**[Verified]**. The following are refused: `0.1234567`, `1e-3`, `.5`, `5.`, `-0.5`, a leading space,
`0x10`, the empty string, `0,5` and `1_000`.

**[Verified] The float hazard is real, not theoretical:**

- `Math.floor(Number("0.001001") * 1e6)` gives **1000**, and `Number("0.000511") * 1e6` gives
  510.99999999999994.
- A float-based parser that truncates would therefore **under-price** the rate by 1 µUSD/Mtok.
- The string parser gives 1001 and 511.

This is the one way rounding could undercharge, and the plan's string format removes it. The static
test ("no `parseFloat`/`Number()` on prices") is worth keeping.

**[Finding]** Under YAML 1.2, an owner who writes `inputUsdPerMillionTokens: 0.50` without quotes gets
the number `0.5`. **[Recommend]**

- the schema accepts **only strings** and refuses numbers;
- the error message says "quote the price, e.g. "0.50"";
- it never converts with `String(n)`, which would turn `1e-7` into `"1e-7"`.

### 4.3 Margin

`conservative = ceil(e × 1.2)` computed as `ceilDiv(e × 6, 5)`:

- it is identical to the plan's `floor((e × 6 + 4) / 5)` for every e from 0 to 2,000,000;
- it is the exact ceiling in every case;
- the largest raw estimate the 8,000 cap allows is **6,666** (6,666 → 8,000; 6,667 → 8,001).

All **[Verified]**; this matches ADR-035's "~6,666".

### 4.4 Rounding direction

`reserve = ceilDiv(cIn × pIn + 1500 × pOut, 10⁶)` and `settle = ceilDiv(in × pIn + out × pOut, 10⁶)`.

- Across 200,000 seeded random cases, `charged × 10⁶ ≥ exact numerator`, and the result is the
  smallest such integer (tight). **[Verified]**
- **No undercharge from rounding is possible** with one ceiling over the combined numerator.
- Rounding input and output separately is also safe, but up to 1 µUSD looser. **[Verified]**
- **[Finding] An implementation trap:** converting the price to µUSD **per token** and truncating
  charges **0** for $0.50/Mtok (500,000 / 10⁶ truncates to 0). Prices must stay per million tokens
  until the single final `ceilDiv`. Add it as a mutation test.

### 4.5 Worked examples from the plan (illustrative $0.50 in / $2.00 out per Mtok)

| Example                                     | Plan         | Recomputed   | Status         |
| ------------------------------------------- | ------------ | ------------ | -------------- |
| Reservation, raw 5,000 → conservative 6,000 | 6,000 µUSD   | 6,000 µUSD   | **[Verified]** |
| Settlement, 4,800 in / 700 out              | 3,800        | 3,800        | **[Verified]** |
| Release                                     | −2,200       | −2,200       | **[Verified]** |
| Overrun, 7,600 in / 1,500 out               | 6,800 (+800) | 6,800 (+800) | **[Verified]** |
| Requests per task / day at 6,000            | 8 / 16       | 8 / 16       | **[Verified]** |

No calculation in the plan failed.

### 4.6 Additional examples

| Case                                                                 | Computation                                   | Result                                                                                                   |
| -------------------------------------------------------------------- | --------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Very small: raw 1 token, prices $0.000001/Mtok                       | ceil((2×1 + 1500×1)/10⁶)                      | **1 µUSD**: the minimum charge, never 0 **[Verified]**                                                   |
| Zero reported usage                                                  | 0                                             | **0 µUSD**. The reserve CHECK requires amounts > 0, so a 0-cost reservation would need a decision (Q-11) |
| Six-decimal prices, $0.270001 / $1.100009, maximum input (raw 6,666) | (8000×270001 + 1500×1100009)/10⁶ = 3,810.0215 | **3,811 µUSD** **[Verified]**                                                                            |
| Maximum allowed price ($1,000/Mtok both ways), maximum tokens        | (8000 + 1500) × 10⁹ / 10⁶                     | **9,500,000 µUSD ($9.50)**: always refused, and within the safe-integer range **[Verified]**             |
| Highest uniform price at which one maximum request fits $0.05        | binary search                                 | **$5.263157/Mtok** **[Verified]**                                                                        |
| Exact task boundary                                                  | committed 44,000 + 6,000 ≤ 50,000             | **fits**                                                                                                 |
| One µUSD over                                                        | 44,001 + 6,000 > 50,000                       | **refused** (also checked for day and month) **[Verified]**                                              |
| After an overrun (committed 50,800)                                  | 50,800 + 1 > 50,000                           | **refused**: a negative remainder blocks all further requests **[Verified]**                             |

### 4.7 Overflow

- With BigInt intermediates, no overflow is possible.
- Results are stored as SQLite `INTEGER` (64-bit) and read back as JS `number`, so they must be ≤
  2⁵³ − 1. A $9.50 maximum reservation is about 10⁷ µUSD, far below that.
- **[Finding] (D5)** Reported token counts are unbounded: zod `int()` accepts `1e300`. `BigInt(1e300)`
  does not throw, but the cost exceeds the safe range and the SQLite bind fails. This is covered in
  section 5.

### 4.8 Reservation and settlement consistency

Over 100,000 seeded cases where reported input ≤ estimate × 1.2 and output ≤ 1,500, **settlement
never exceeded the reservation** **[Verified]**. The ADR-035 residual risk arises only when the
estimate's margin is too small, or (D2) when output goes above 1,500. One extra output token (1,501)
already causes an overrun **[Verified]**.

---

## 5. Reservation and settlement review

Every outcome after T1 commits, and the accounting result for each:

| #   | Outcome                                            | Usage known?                             | Settle basis                                   | Ledger effect                       | Unambiguous?                                              |
| --- | -------------------------------------------------- | ---------------------------------------- | ---------------------------------------------- | ----------------------------------- | --------------------------------------------------------- |
| 1   | Completed, usage reported                          | yes                                      | reported                                       | delta = cost − reserve (−, 0 or +)  | yes                                                       |
| 2   | Completed, usage missing (`unavailable`)           | no                                       | unverified                                     | 0: full reservation stays           | yes                                                       |
| 3   | Provider error before the first byte (4xx/5xx/429) | usually no                               | unverified                                     | 0                                   | yes (P6)                                                  |
| 4   | Error after streaming started                      | partial at best                          | unverified                                     | 0                                   | yes                                                       |
| 5   | HTTP timeout                                       | no                                       | unverified                                     | 0, never released **[Approved]**    | yes                                                       |
| 6   | User cancellation                                  | no (stream aborted)                      | unverified                                     | 0                                   | yes                                                       |
| 7   | Client-side output-limit stop                      | `unavailable` (Ollama, verified in code) | unverified                                     | 0                                   | yes                                                       |
| 8   | Error event that _does_ carry reported usage       | yes                                      | reported                                       | delta                               | **needs a rule**: see below                               |
| 9   | Process crash between T1 and T2                    | no                                       | recovery → unverified                          | 0                                   | yes (D3 precondition)                                     |
| 10  | T2 write fails (disk full, `SQLITE_BUSY`)          | known in memory, lost                    | stays `in_flight`, then recovery → unverified  | 0                                   | yes; the reported usage is lost, a conservative direction |
| 11  | T2 called twice                                    | n/a                                      | second refused                                 | none                                | yes **[Verified]**                                        |
| 12  | Retry                                              | n/a                                      | new request and new reservation **[Approved]** | separate rows                       | yes                                                       |
| 13  | Concurrent requests in one task                    | n/a                                      | each its own T1/T2                             | sums read inside T1                 | yes **[Verified]**                                        |
| 14  | Absurd reported usage (e.g. 10¹² tokens)           | "yes"                                    | **undefined in the plan**                      | —                                   | **no (D5)**                                               |
| 15  | Reported usage of 0/0 for a non-empty answer       | "yes"                                    | reported                                       | delta = −reserve, so it is released | yes per ADR, but suspect (P15)                            |

**[Finding] Row 8.** ADR-029 says a failed attempt keeps its reservation "unless the provider reports
usage for it". The plan's T2 should therefore settle on `reported` whenever a validated `usage` event
with origin `reported` arrived, whatever the outcome. The contract allows at most one usage event per
stream, and the stream validator checks it. Phase 5 providers must not emit `reported` usage for a
partial stream, as the Ollama rule already requires. **[Recommend]** Make this explicit in T2 and add
a test: "error + reported usage → reported basis".

**[Finding] D5, row 14.** A provider bug or a hostile endpoint could report huge counts.

- The cost computation either throws or binds a value SQLite cannot store; the request then stays
  `in_flight` and recovery turns it into "unverified".
- The money is safe: it stays charged at the reservation.
- The overrun goes unrecorded, so its cause is lost.

**[Recommend]** Bound reported counts at settlement, for example ≤ 10⁹ each and safe integers. A
reported count above the requested `maxOutputTokens` + 1 or above the model's context window is an
**anomaly**: settle it as `reported` at its value if that is computable, log it, and never release
below the reservation in that case. The exact rule is an owner decision (Q-6).

**[Finding] D6, refusal semantics.** The plan says T1 is "all or nothing". On refusal, nothing is
reserved, but the task must still become `failed` with reason `budget`, and the event must carry the
scope and amounts **as read inside T1**. **[Recommend]**

- On refusal, T1 **commits** the task transition and its event instead of the reservation.
- Alternatively, T1 returns the refusal and a second transaction records it. A concurrent change
  between them only affects the numbers in the event, not money.

The first option is simpler to test. Either way, the refusal must happen **before any byte is
sent**.

**[Finding] D8, settle amount not tied to its inputs.** The `settle` row's `amount_uusd` is computed
in code, and no constraint ties it to the reported tokens × snapshot price. **[Recommend]**

- store `settled_uusd` on `model_requests`;
- add a trigger that requires `settle.amount = settled_uusd − reserve.amount` for basis `reported`;
- add a unit test that recomputes the amount from the stored tokens and snapshot.

This is cheap and turns an arithmetic bug into a refused write.

**Verified by simulation** (`sim.mjs`, 38/38 passed):

- duplicate settlement is refused by the compare-and-set, and the totals do not change;
- `UNIQUE(request_id, kind)` refuses a second reserve row;
- an unverified settle row must be 0;
- a settle row must carry the reservation's task and period (trigger);
- a settle row without a reserve row is refused (trigger).

---

## 6. Concurrency and budget enforcement review

**[Approved]** Limits: $0.05 per task (cumulative), $0.10 per UTC day, $2.00 per UTC month
(ADR-029 C3, ADR-033).

**[Verified] by simulation**, using the same pragmas as `src/storage/sqlite.ts`:

| Scenario                                                                                                                                                                                | Result                                                                                                                                             |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Two connections, same file, both reserve $0.03 on one task                                                                                                                              | first admitted; second refused (`task` scope)                                                                                                      |
| One connection holds `BEGIN IMMEDIATE`; another reserves with a 200 ms busy timeout                                                                                                     | throws "database is locked"; **nothing written** (fails closed)                                                                                    |
| 8 processes × 6 attempts at 6,000 µUSD, released together after a barrier, 4 tasks                                                                                                      | exactly **16 admitted**, day total **96,000 ≤ 100,000**, no task over 50,000, 0 busy errors; same result on a second run                           |
| **Mutation:** totals read outside the write transaction, 8 processes                                                                                                                    | **day total 120,000 and 126,000** (two runs): **overspent**; the race test detects it                                                              |
| **Mutation, deterministic:** two connections both read 0, both write 30,000                                                                                                             | task total 60,000 against a 50,000 cap: overspent                                                                                                  |
| 40 random runs × 400 operations (reserve / settle reported, overrun or unverified / duplicate settle / crash and recover), time moving across midnight and the month end, seed 20261204 | **0** reservations admitted over a limit; **0** mismatches with an independent shadow model; 262 overruns and 719 unverified settlements exercised |
| Reservation at 23:59:59.999 with the day exhausted                                                                                                                                      | refused (same UTC day)                                                                                                                             |
| Reservation at 00:00:00.000                                                                                                                                                             | admitted against the new day                                                                                                                       |
| Reserved 23:59:59, settled +1,000 at 00:00:30 the next day                                                                                                                              | the overrun is charged to the **reservation's** day (13,000 vs 0) **[Approved, ADR-033]**                                                          |

**Can the design approve a reservation that should have been rejected?** Not under these conditions:

1. the totals are read **inside** the same `BEGIN IMMEDIATE` transaction that writes the reservation;
2. every money row goes through T1, T2 and T3;
3. the clock condition below holds;
4. the database file is the only ledger (see section 9 for `AMOS_DATA_DIR`).

The only _accepted_ way to exceed a cap is the ADR-035 overrun, which is bounded by one request's
estimation error **[Approved]**. **D2 removes the other way, output above 1,500 tokens.**

**WAL detail [Verified in the SQLite design, consistent with the simulation].** In WAL mode,
`BEGIN IMMEDIATE` takes the write lock and starts the read snapshot together, so the totals read
inside T1 always include every committed reservation. Under a `DEFERRED` transaction that read first,
the later write would fail with `SQLITE_BUSY` (stale snapshot); that also fails closed, but only by
error. The project's `transaction()` already uses `IMMEDIATE`; keep it so.

**Outstanding reservations** count in full, because the reserve row is in the sum until a settle row
adjusts it. That is the approved behaviour.

**Busy:** with `busy_timeout = 5000`, a T1 that cannot take the lock throws after 5 s, and the
request is not sent. **[Recommend]**

- the guard maps `SQLITE_BUSY` to a `STORAGE` error, not `BUDGET`, so it is not mistaken for an empty
  budget;
- the task fails instead of retrying the reservation silently.

**Clock:**

- **Backwards** by more than 5 minutes: refused **[Verified]**.
- 4 minutes back: admitted **[Verified]**.
- **[Finding] D7, forward jump.** A reservation made while the clock was ahead, for example in the
  next month, writes a future-dated row. Two things follow:
  - **(a)** A forward jump into a new month or day gives a fresh period budget. ADR-033 accepts this
    because the owner is trusted with the clock.
  - **(b)** After the clock is corrected, **every** cloud reservation is refused with `budget_clock`
    until real time passes the future row minus 5 minutes **[Verified]**. That can mean weeks.

  It fails closed, but with no way out. **[Recommend]** Make `amos doctor` show the newest ledger
  timestamp and say why, and let the owner decide the remedy (Q-7).

---

## 7. Pricing configuration review

| Topic                           | Assessment                                                                                                                                                                                                                                                                                                                                            |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Decimal strings                 | Sound **[Verified]**. Refuse YAML numbers (section 4.2).                                                                                                                                                                                                                                                                                              |
| `effectiveFrom`                 | Under YAML 1.2, `2026-12-01` stays a string **[Verified]**. Validate it as a real calendar date (refuse `2026-02-30`) by round-tripping through `Date.UTC`.                                                                                                                                                                                           |
| Selection rule                  | Latest `effectiveFrom` ≤ the reservation's UTC **date** **[Recommend]**. It is date-based, so a price change takes effect at 00:00 UTC on that date. A provider changing its price mid-day is out of AMOS's control; the margin and the console limit cover it.                                                                                       |
| Future-dated entries            | Ignored until their date **[Recommend]**. A config with **only** future entries means "unknown price → no request" **[Approved]**.                                                                                                                                                                                                                    |
| Historical entries              | Allowed and needed for audit. Duplicate `(provider, model, effectiveFrom)` refused **[Recommend]**.                                                                                                                                                                                                                                                   |
| Missing price                   | No request, reason `price_unknown` **[Approved]**, checked **before** the gate and T1, and **again** inside T1 from the snapshot the guard passes.                                                                                                                                                                                                    |
| Old prices staying active       | **[Finding]** There is no expiry (P3), so a price from a year ago stays in force indefinitely. The risk is undercharging after a provider price rise. The overrun log shows nothing, because settlement uses the same old price. **[Recommend]** `amos doctor` warns when the price in force is older than N days (Q-3).                              |
| Provider/model matching         | Exact string match on the provider id and the model name **sent** to the provider. **[Finding]** Providers re-point aliases such as `deepseek-chat` to new model versions, possibly at a new price. AMOS cannot detect this; document it next to P3.                                                                                                  |
| Prices for local providers      | Refused at config validation **[Recommend]**. The database trigger also refuses ledger rows for local requests **[Verified]**.                                                                                                                                                                                                                        |
| Price changed after reservation | **Cannot change the cost of a reserved request**: T1 snapshots `price_input`, `price_output` and `effective_from` into `model_requests`, and T2 must use the snapshot **[Recommend P10]**. A mutation test ("settle at the current price") is in the matrix. Removing the price entry later also has no effect on reserved requests.                  |
| Config compatibility            | The `configSchema` is strict. Adding `cloud`, `budget` and `pricing` with defaults (cloud off, approved limits, empty pricing) keeps existing `config.yaml` files valid. An existing file with an enabled cloud provider and no `cloud.enabled` becomes **gate-denied**, which is the intended behaviour change; the doctor output should explain it. |
| Limits changed in config        | Lowering below the committed total → everything is refused until the period rolls over (fail closed). Raising: see P8.                                                                                                                                                                                                                                |

---

## 8. Token estimator review

**[Approved]** A script-aware heuristic with no tokenizer dependency (Phase 4 open question). The 20%
margin and the 8,000 input cap apply to the conservative estimate (ADR-034, ADR-035).

**What can and cannot be established here.** No tokenizer for DeepSeek or Model Studio models is
available offline, and this review installed none. **Accuracy against real tokenizers was therefore
not measured.** Every claim below is either a hard bound or a stated risk.

**One hard fact [Verified by construction].** For byte-level BPE tokenizers (the GPT family and, as
far as public material says, the DeepSeek and Qwen families), every token covers **at least one UTF-8
byte**. So the number of tokens is **at most** the number of UTF-8 bytes, plus chat-template or special
tokens. This is a guaranteed upper bound, and it is roughly 2.5 times the proposed estimate.

Output of `estimator.mjs` (the plan's heuristic: ASCII runs ⌈chars/3⌉; every non-ASCII code point
counts 1; the per-message and per-request overhead is not included):

| Sample           | Chars | UTF-8 bytes | Estimate | Conservative | Bytes / conservative |
| ---------------- | ----: | ----------: | -------: | -----------: | -------------------: |
| English          |   308 |         308 |      103 |          124 |                 2.48 |
| Chinese          |   116 |         348 |      116 |          140 |                 2.49 |
| Japanese         |   120 |         360 |      120 |          144 |                 2.50 |
| Korean           |   116 |         292 |      116 |          140 |                 2.09 |
| Mixed CN/EN      |   196 |         268 |       96 |          116 |                 2.31 |
| Code             |   248 |         248 |       83 |          100 |                 2.48 |
| JSON             |   264 |         264 |       88 |          106 |                 2.49 |
| URLs             |   148 |         148 |       50 |           60 |                 2.47 |
| Whitespace-heavy |   253 |         253 |       85 |          102 |                 2.48 |
| Hex/UUID/base64  |   210 |         210 |       70 |           84 |                 2.50 |
| Emoji            |    50 |         200 |       50 |           60 |                 3.33 |
| Devanagari       |   110 |         290 |      110 |          132 |                 2.20 |
| Thai             |   104 |         312 |      104 |          125 |                 2.50 |
| "hi"             |     2 |           2 |        1 |            2 |                 1.00 |

**Assessment by content type** (risk statements, not measurements):

- **English prose:** BPE tokenizers commonly average about 4 characters per token. The estimate of 3
  should over-count by about 30% before the margin. Likely safe.
- **Chinese, Japanese, Korean:** counting 1 per character is safe if the tokenizer has common CJK
  characters as single tokens. **Rare** characters can take 2–3 tokens in byte-level BPE. Mostly
  safe; there is a small risk for rare-character text.
- **Code, JSON, URLs:** punctuation-dense ASCII often tokenizes at 2–3 characters per token. ⌈/3⌉ ×
  1.2 is about 2.5 characters per token, which is marginal.
- **Hex, UUIDs, base64:** random strings tokenize badly and can fall **below** 2.5 characters per
  token. **This is the most likely case of undercounting** (unvalidated). AMOS's own ids (`task_<uuid>`)
  will appear in tool results in M2.
- **Emoji, Devanagari, Thai and other non-CJK non-ASCII:** byte-level BPE often uses more than one
  token per code point (emoji are 4 bytes). Counting **1 per code point can undercount**
  (unvalidated).
- **Whitespace runs:** usually merged into few tokens, so over-counted. Safe.
- **Very short messages:** dominated by the per-message and per-request template overhead (8 and 16 in
  the plan). Those numbers are themselves unvalidated, but small in absolute terms.
- **Large messages:** errors grow in proportion; the 20% margin is proportional too.

**[Recommend] (P5 revision, no dependency):**

- count **UTF-8 bytes** for code points in the astral planes (emoji) and for non-CJK non-ASCII
  scripts, which is the guaranteed bound for them;
- count runs of hex digits or base64 letters at ⌈chars/2⌉;
- keep ⌈chars/3⌉ for other ASCII and 1 per character for CJK.

This makes the estimator stricter only where undercounting is plausible.

**Calibration:**

- add a test fixture of `(text, reported input tokens)` pairs from the Ollama laptop run (now) and
  from Phase 6 (cloud);
- record the ratio of reported to conservative estimate;
- any ratio above 1 is an overrun case to review.

**Is 20% reasonable?** For English and CJK prose with this deliberately pessimistic heuristic, very
probably yes. For random strings and emoji with the unrevised heuristic, it **cannot be shown**. That
is why P5 is classed "cannot be validated" (section 11).

**Is the 8,000 input cap enforced consistently?** It cannot be today: nothing enforces it until Phase 4. **[Recommend]**

- one function `checkInputLimit(renderedMessages)` is the only way to obtain the estimate used both
  for the cap and for the reservation;
- the guard computes it from the **same message array** the provider will send, for local and cloud
  requests alike **[Approved, ADR-029: token limits apply to local too]**;
- a test checks that the estimate used in T1 equals the one used for the cap.

The system prompt and tool results must be inside that array (ADR-034).

---

## 9. Privacy and security review

| Property                                          | Status                                                                                                                                                                                                                                                             |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Cloud off by default                              | **Not yet**: no `cloud.enabled` exists **[Verified]**. P9 adds it to the gate policy and to T1. No cloud implementation exists, so nothing is reachable today.                                                                                                     |
| Local providers usable without opt-in             | With P9's formula `p.enabled && (location === 'local' \|\| cloud.enabled)`, yes. Test it.                                                                                                                                                                          |
| `local_only` never reaches cloud                  | Enforced by `decideEgress` **[Verified]**; unchanged by Phase 4.                                                                                                                                                                                                   |
| Unclassified → `local_only`                       | `DEFAULT_UNCLASSIFIED_LABEL` **[Verified]**.                                                                                                                                                                                                                       |
| `personal` needs explicit authorisation           | `allowPersonalData: true` per provider **[Verified]**.                                                                                                                                                                                                             |
| `public` still goes through the gate              | Yes; the enabled check and the secret scan still apply **[Verified]**.                                                                                                                                                                                             |
| An enabled provider cannot bypass `cloud.enabled` | After P9, the gate denies it, and T1 refuses it independently. **But see D1.**                                                                                                                                                                                     |
| Model output cannot override budgets              | Limits and prices come only from config loaded at startup; environment overrides exclude them **[Verified]**; model text is never parsed for money **[Recommend]**. M2 tools must be denied write access to the config dir and the data dir (THREAT_MODEL T5/T14). |

**[Finding] D1, the budget is enforced by convention, privacy by construction.**

- The gate makes privacy impossible to skip: the transport refuses a body without a genuine
  clearance.
- The budget guard is a library that the provider-calling code is _supposed_ to use (`runMeteredRequest`).
- A Phase 5 cloud provider, or any later code, can obtain a clearance and send through `HttpClient`
  without a reservation, and no test or runtime check would notice.

This is the largest remaining bypass. **[Recommend]**

- Phase 4 defines an unforgeable `BudgetReservation` token (a module-private `WeakSet`, the same
  pattern as clearances), issued only by T1 and bound to `{requestId, providerId, origin}`.
- For cloud providers, `HttpClient` refuses a send without a live reservation for the clearance's
  origin. Alternatively, `authorizeForProvider` for a `cloud` policy requires the token.
- The reservation is single-use, and T2 or T3 invalidates it.

Whether the transport change lands in Phase 4 or with the first cloud provider in Phase 5 is Q-1.
Phase 4 should at least ship the token and a test that a cloud send without one fails.

**[Finding] D2, the output limit is not tied to the reservation.**

- `ProviderRequest.maxOutputTokens` is checked only for being positive.
- Model capability defaults may exceed 1,500.
- The plan reserves 1,500 output tokens (P4), so a request asking for 4,096 could settle at almost
  three times its reservation. That is not the "one request's estimation error" ADR-035 accepts.

**[Recommend]** The guard sets `maxOutputTokens = min(requested, 1500)`, or refuses a request above
1,500, for local and cloud requests alike, and a test checks it. ADR-029 already fixes the 1,500 limit
per request, so this is an implementation duty, not a new policy.

**Other findings:**

- **The ledger depends on the data directory.** Budgets are tied to the database selected by
  `AMOS_DATA_DIR`. Pointing it at a new directory, or deleting `amos.db`, starts an empty ledger with
  full budgets. This is inherent and consistent with "audit is append-only for AMOS, not
  tamper-proof" (STORAGE.md). Document it in the new ADR; the provider console limit is the backstop
  **[Approved, ADR-029 rule 6]**.
- **Gate before reservation.** The plan authorises egress before T1, so a privacy refusal never books
  money. That is correct. The clearance and the reservation must refer to the same request (D1 binding).
- **Logs** carry only ids, counts, amounts and provider/model names. Test that budget-refusal events
  hold no content (the `task_events.details` flat JSON already limits what fits).
- **Provider-reported usage is trusted** **[Approved]**. Under-reporting cannot be detected; P15 logs
  anomalies only.

---

## 10. Crash recovery and audit review

**[Verified] by simulation:**

- three processes each reserved, then exited before settling;
- all three requests stayed `in_flight`, charged in full (18,000 µUSD);
- recovery settled all three as `unverified`, with the charge unchanged;
- a second recovery run found nothing to do, and the totals did not change.

**[Finding] D3, recovery precondition.** T3 settles **every** `in_flight` request as `interrupted`.

- If it runs while another process has a live request on the same database, that request is marked
  interrupted.
- Its later T2 then fails the compare-and-set, so its reported usage is lost.
- **Money is safe**, because the full reservation stays. The audit record is wrong.

Today only one process should exist (the daemon), but the storage layer has no lock; the
single-instance rule is ADR-030 and Phase 8. **[Recommend]**

- document "recovery runs only while holding the single-instance lock" as a precondition of the
  recovery function;
- until Phase 8, the only caller is the test suite;
- Phase 8's acceptance includes "recovery runs after taking the instance lock".

**[Finding] D4, P17 against `transaction()`.** `transaction()` refuses nesting, so "recover requests
in the same transaction as `markRunningInterrupted`" needs one of these:

- **(a)** a new `recoverAtStartup(ctx)` that opens one transaction and calls helpers that do _not_
  open their own (the current `markRunningInterrupted` body moves into such a helper);
- **(b)** two transactions in a fixed order (requests first, then tasks). That is also safe for money:
  a crash between them leaves the tasks `running`, and they are interrupted on the next start.

Option (a) touches Phase 3 code, so it needs care and the full Phase 3 suite.

Separately, request recovery must select by `model_requests.state = 'in_flight'`, **not** by task
status. A task can be `cancelled` or `failed` while a request is still in flight (cancellation
recorded before T2), and the plan's text already says "every in_flight request". Keep it that way and
test it.

**Settlement failure:** see section 5, row 10. The request stays `in_flight`, recovery settles it
`unverified`, and the result is conservative.

**Append-only guarantees [Verified]:** triggers refuse `UPDATE` and `DELETE` on the ledger. Both stop
AMOS code, not direct file edits (the same limit as `task_events`, STORAGE.md).

**M6 hash-chain compatibility:** append-only rows with an `AUTOINCREMENT` id and immutable columns can
be chained later. **[Recommend]**

- the ledger uses a canonical column order and no floating values;
- `model_requests` keeps its compare-and-set updates limited to the `in_flight → finished`
  transition.

M6 can then chain the ledger, plus a "request finished" record if wanted. Nothing in the plan
prevents this.

---

## 11. P1–P18: decision-by-decision assessment

| #   | Decision (plan)                                                             | Classification                                  | Reasoning                                                                                                                                                                                                                                                                                                                                                                                                                          |
| --- | --------------------------------------------------------------------------- | ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P1  | Integer µUSD, BigInt intermediates, round up                                | **Sound and ready**                             | 78 checks and 200k random cases **[Verified]**. Add the per-token truncation trap (section 4.4) as a mutation test.                                                                                                                                                                                                                                                                                                                |
| P2  | Decimal-string prices per Mtok, `effectiveFrom`, latest ≤ date              | **Sound but needs clarification**               | Refuse YAML numbers; validate real dates; date granularity in UTC; the selection uses the **reservation** date; duplicates refused.                                                                                                                                                                                                                                                                                                |
| P3  | No automatic price expiry                                                   | **Sound but needs clarification**               | Safe only with a visible staleness warning; model-alias re-pointing is undetectable (Q-3).                                                                                                                                                                                                                                                                                                                                         |
| P4  | Always reserve the full 1,500 output tokens                                 | **Sound but needs clarification**               | It matches ADR-029/035 literally and is conservative for smaller requests. **Unsafe without D2**: the guard must also cap `maxOutputTokens` at 1,500. Reserving `min(requested, 1500)` would be tighter but is a policy change (Q-4).                                                                                                                                                                                              |
| P5  | Script-aware estimator, no dependency                                       | **Cannot be validated with available evidence** | No tokenizer evidence. Plausible for prose and CJK; may undercount random strings, emoji and non-CJK scripts. Revise as in section 8 and calibrate with reported counts.                                                                                                                                                                                                                                                           |
| P6  | Keep the reservation after every error, including 4xx                       | **Sound and ready**                             | ADR-029 literally ("a failed or aborted attempt keeps its reservation unless the provider reports usage"). The cost is false "spent" amounts on hard 4xx errors, a conservative direction. Add the rule for row 8 in section 5.                                                                                                                                                                                                    |
| P7  | 5-minute clock tolerance                                                    | **Sound but needs clarification**               | Backward protection verified. The lock-out after a forward jump (D7) has no remedy. Should the comparison use the newest `at` over _all_ ledger rows or reservation rows only? All rows is stricter; recommend all rows.                                                                                                                                                                                                           |
| P8  | Limits can only be lowered; raising refused                                 | **Needs revision**                              | Stricter than ADR-029 ("approved defaults, all configurable"). A ceiling in code is an owner policy change; it either needs an ADR amendment or should be dropped. Alternative: allow raising with a startup warning and an audit event (Q-8).                                                                                                                                                                                     |
| P9  | `cloud.enabled` (default false) in the gate policy and T1                   | **Sound but needs clarification**               | Correct and in two places. Still bypassable at the transport (D1): add the reservation token. Specify that `doctor` shows the cloud-disabled denial clearly.                                                                                                                                                                                                                                                                       |
| P10 | `model_requests` (CAS) + append-only `budget_ledger`, UNIQUE, local trigger | **Sound but needs clarification**               | Simulation verified the constraints. Add: a settle-requires-reserve trigger, a period/task-copy trigger, `settled_uusd` with a consistency trigger (D8), price-snapshot NOT NULL for cloud and NULL for local, and an `in_flight ⇔ outcome IS NULL` CHECK.                                                                                                                                                                         |
| P11 | Budget refusals as `task_events`, not request rows                          | **Sound and ready**                             | Nothing was sent, so there is no request. The refusal commits with the task transition (D6).                                                                                                                                                                                                                                                                                                                                       |
| P12 | New reason codes and error code `BUDGET`                                    | **Sound and ready**                             | The reason `CHECK` is a pattern, so no schema change is needed **[Verified]**. `SQLITE_BUSY` stays `STORAGE`.                                                                                                                                                                                                                                                                                                                      |
| P13 | Ollama stream safety stop unchanged                                         | **Needs revision**                              | ADR-035 requires the client-side stop at the **conservative estimate** of streamed output; ADR-036 made the 32-character rule provisional "until the Phase 4 estimator exists". There is no money impact for local, but leaving it contradicts the ADRs. Either switch it in Phase 4 (small change, an Ollama test update) or record a dated deferral (Q-9). Cloud providers in Phase 5 must use the Phase 4 estimator either way. |
| P14 | `Usage` schema unchanged; cached input at full price                        | **Sound but needs clarification**               | Charging cached input at full price over-charges, which is safe. **Reasoning tokens** are the risk: Phase 5 must map the provider's _total billed output_ (including reasoning) into `outputTokens`, and refuse models whose reasoning is not bounded by the output cap **[Approved, ADR-035]**. Also add an upper bound to `tokenCount` (D5).                                                                                     |
| P15 | Usage anomalies logged only                                                 | **Sound but needs clarification**               | Define the thresholds exactly (output > requested limit; input < 50% of the raw estimate; 0/0 with non-empty output; counts > 10⁹). Decide whether absurd values are settled as reported or kept unverified (Q-6).                                                                                                                                                                                                                 |
| P16 | Local requests recorded, no money                                           | **Sound and ready**                             | The trigger refuses local ledger rows **[Verified]**. The token caps still apply locally **[Approved]**.                                                                                                                                                                                                                                                                                                                           |
| P17 | Request recovery in the same transaction as task recovery                   | **Sound but needs clarification**               | Requires restructuring because `transaction()` cannot nest (D4); select by request state; precondition: the single-instance lock (D3). Two ordered transactions are an acceptable alternative.                                                                                                                                                                                                                                     |
| P18 | Validate task ≤ day ≤ month                                                 | **Sound and ready**                             | It prevents configurations where a scope can never bind. Also require each limit > 0, or define 0 as "cloud fully blocked".                                                                                                                                                                                                                                                                                                        |

**Totals:**

- sound and ready: 6 (P1, P6, P11, P12, P16, P18);
- sound but needs clarification: 9 (P2, P3, P4, P7, P9, P10, P14, P15, P17);
- needs revision: 2 (P8, P13);
- cannot be validated: 1 (P5);
- potentially unsafe: none on its own (P4 becomes unsafe only if D2 is not fixed).

---

## 12. Detailed implementation test matrix

All tests are **[Proposed]**: none exists in the project.

Abbreviations: T = task scope, D = day, M = month. "Committed" means the ledger sum. Unless a test
states otherwise, prices are $0.50 in / $2.00 out per Mtok, so a request with a raw estimate of 5,000
tokens reserves 6,000 µUSD.

### 12.1 Unit tests (`src/budget/`)

| ID  | Scenario                          | Initial conditions                                            | Operation                                                                        | Expected DB state | Expected budget outcome                     | Property                   |
| --- | --------------------------------- | ------------------------------------------------------------- | -------------------------------------------------------------------------------- | ----------------- | ------------------------------------------- | -------------------------- |
| U1  | Money parse, valid strings        | —                                                             | parse `"0.05"`, `"2.00"`, `"0.000001"`, `"0.123456"`, `"1000"`                   | n/a               | 50,000 / 2,000,000 / 1 / 123,456 / 10⁹ µUSD | exact money                |
| U2  | Money parse, invalid              | —                                                             | `"0.1234567"`, `"1e-3"`, `".5"`, `"5."`, `"-1"`, `" 1"`, `"1_0"`, a number `0.5` | n/a               | refused (CONFIG)                            | no floats, fail closed     |
| U3  | Float trap                        | —                                                             | parse `"0.001001"`                                                               | n/a               | 1,001 (not 1,000)                           | no undercharge             |
| U4  | Margin edges                      | —                                                             | conservative(0, 1, 4, 5, 6, 6666, 6667)                                          | n/a               | 0, 2, 5, 6, 8, 8000, 8001                   | ceil, no undercount        |
| U5  | ceilDiv                           | —                                                             | random 10⁵ cases                                                                 | n/a               | `q×d ≥ n > (q−1)×d`                         | tight rounding up          |
| U6  | Reservation formula               | raw 5,000                                                     | reserve                                                                          | n/a               | 6,000                                       | ADR-035 formula            |
| U7  | Settlement formula                | 4,800 / 700                                                   | settle                                                                           | n/a               | 3,800                                       | reported cost              |
| U8  | Six-decimal prices, maximum input | $0.270001 / $1.100009, raw 6,666                              | reserve                                                                          | n/a               | 3,811                                       | precision                  |
| U9  | Safe-integer guard                | count 10¹², price 10⁹                                         | settle                                                                           | n/a               | anomaly path (D5), no throw past the guard  | bounded arithmetic         |
| U10 | Period keys                       | `23:59:59.999Z`, `00:00:00.000Z`, month and year ends         | dayKey / monthKey                                                                | n/a               | correct UTC keys                            | ADR-033                    |
| U11 | TZ invariance                     | child process `TZ=Asia/Shanghai` and `TZ=America/Los_Angeles` | the U10 keys                                                                     | n/a               | identical                                   | ADR-033                    |
| U12 | Price selection                   | entries on 11-01, 12-01 and 12-15 (future)                    | lookup at 12-04 and 11-30                                                        | n/a               | 12-01 entry; 11-01 entry                    | effective date             |
| U13 | Future-only price                 | only a 12-15 entry                                            | lookup at 12-04                                                                  | n/a               | `price_unknown`                             | unknown → refuse           |
| U14 | Estimator monotonic               | random text                                                   | estimate(a + b) ≥ estimate(a)                                                    | n/a               | holds                                       | no gaming by concatenation |
| U15 | Estimator floor                   | non-empty text                                                | estimate                                                                         | n/a               | ≥ 1                                         | never zero                 |
| U16 | Estimator scripts                 | the section 8 samples                                         | estimate                                                                         | n/a               | ≥ the documented per-script minimum         | regression guard           |
| U17 | Input cap                         | conservative 8,000 / 8,001                                    | checkInputLimit                                                                  | n/a               | pass / `input_too_large`                    | ADR-034                    |
| U18 | Output cap (D2)                   | requested 4,096                                               | guard request build                                                              | n/a               | sent with 1,500, or refused                 | ADR-029 per-request cap    |

### 12.2 SQLite constraint tests (migration 3)

| ID  | Scenario                                                | Operation (direct SQL)          | Expected                                      | Property                         |
| --- | ------------------------------------------------------- | ------------------------------- | --------------------------------------------- | -------------------------------- |
| C1  | Ledger UPDATE                                           | `UPDATE budget_ledger …`        | refused                                       | append-only                      |
| C2  | Ledger DELETE                                           | `DELETE FROM budget_ledger`     | refused                                       | append-only                      |
| C3  | Second reserve or settle per request                    | insert a duplicate kind         | UNIQUE violation                              | no double booking or settlement  |
| C4  | Reserve ≤ 0                                             | amount 0 or −1                  | CHECK                                         | no free or negative reservations |
| C5  | Unverified settle ≠ 0                                   | basis unverified, amount −6,000 | CHECK                                         | unknown is never released        |
| C6  | Settle with a different period or task                  | insert                          | trigger refuses                               | ADR-033 period rule              |
| C7  | Settle without a reserve                                | insert                          | trigger refuses                               | ordering                         |
| C8  | Ledger row for a local request                          | insert                          | trigger refuses                               | local never charges cloud        |
| C9  | Local request with a price                              | insert `model_requests`         | CHECK                                         | consistency                      |
| C10 | `in_flight` with an outcome, or finished without one    | insert                          | CHECK                                         | state integrity                  |
| C11 | `settled_uusd` inconsistent with the settle amount (D8) | insert                          | trigger refuses                               | arithmetic integrity             |
| C12 | Timestamps and ids                                      | bad ISO string or id prefix     | CHECK                                         | as in Phase 3                    |
| C13 | Migration hash frozen                                   | edit the migration 3 SQL        | refused                                       | as in Phase 3                    |
| C14 | Migrating an existing v2 database                       | v2 database with data           | migrated to v3, snapshot written, data intact | upgrade safety                   |

The simulation verified C1–C9 against an equivalent schema **[Verified in scratch, not in the project]**.

### 12.3 Integration tests (repository and guard, fake providers)

| ID  | Scenario                        | Initial conditions                                | Operation                        | Expected DB state                                                      | Expected budget outcome           | Property                  |
| --- | ------------------------------- | ------------------------------------------------- | -------------------------------- | ---------------------------------------------------------------------- | --------------------------------- | ------------------------- |
| I1  | Default config                  | `cloud.enabled` absent                            | cloud request                    | no request row; task `failed`/`cloud_disabled` (or denied at the gate) | none reserved                     | opt-in                    |
| I2  | Enabled provider, cloud off     | provider `enabled: true`                          | gate authorise                   | —                                                                      | denied                            | P9 at the gate            |
| I3  | Local without opt-in            | Ollama, cloud off                                 | request                          | local request row; no ledger rows                                      | no money                          | local first               |
| I4  | Unknown price                   | cloud on, no price                                | request                          | task failed `price_unknown`                                            | nothing reserved                  | ADR-029                   |
| I5  | Each cap separately             | committed T = 44,001 (then D, then M, separately) | reserve 6,000                    | refusal event with scope                                               | refused                           | cumulative caps           |
| I6  | Exact fit                       | committed 44,000                                  | reserve 6,000                    | request + reserve row                                                  | admitted                          | ≤ boundary                |
| I7  | Cumulative over retries         | 8 attempts of 6,000                               | a 9th                            | 8 reserve rows                                                         | 9th refused                       | retry = new reservation   |
| I8  | Reported settlement             | reserved 6,000                                    | usage 4,800/700                  | settle −2,200, reported                                                | committed 3,800                   | settlement                |
| I9  | Overrun                         | reserved 6,000                                    | usage 7,600/1,500                | settle +800; overrun logged                                            | next request refused if exhausted | ADR-035 disclosure        |
| I10 | Missing usage                   | reserved                                          | usage `unavailable`              | settle 0, unverified                                                   | 6,000 stays                       | fail closed               |
| I11 | Timeout                         | fake server hangs                                 | abort on timeout                 | settle 0, unverified, outcome failed                                   | 6,000 stays                       | never release on timeout  |
| I12 | Cancellation                    | stream started                                    | cancel                           | unverified, outcome cancelled                                          | stays                             | —                         |
| I13 | Partial stream + error          | error after the first byte                        | —                                | unverified                                                             | stays                             | —                         |
| I14 | Error + reported usage (row 8)  | 4xx with a usage event                            | —                                | settle reported                                                        | actual cost                       | ADR-029 "unless reported" |
| I15 | Output-limit stop               | fake ignores the limit                            | client stop                      | unverified                                                             | stays                             | —                         |
| I16 | Price changed after reservation | reserve, then swap config prices                  | settle                           | uses the snapshot                                                      | as reserved price                 | snapshot                  |
| I17 | Duplicate settle                | settled                                           | settle again                     | unchanged                                                              | unchanged                         | exactly once              |
| I18 | Midnight crossing               | reserve 23:59:59, settle 00:00:30                 | —                                | settle in the old day                                                  | old day adjusted                  | ADR-033                   |
| I19 | Month crossing                  | reserve 11-30 23:59:59 UTC                        | settle 12-01                     | settle in 2026-11                                                      | November adjusted                 | ADR-033                   |
| I20 | Clock backwards                 | newest row at T                                   | reserve at T − 6 min / T − 4 min | refusal event / admitted                                               | `budget_clock` / ok               | ADR-033                   |
| I21 | Clock forward lock-out (D7)     | future row                                        | reserve at the real time         | refusal                                                                | `budget_clock`; doctor explains   | fail closed, visible      |
| I22 | Absurd usage (D5)               | usage 10¹²                                        | settle                           | anomaly path per Q-6                                                   | never below the reservation       | bounded trust             |
| I23 | Refusal content                 | refused request                                   | inspect event                    | details hold only numbers and scope                                    | —                                 | no content leak           |
| I24 | Task not running                | task `cancelled`                                  | reserve                          | nothing                                                                | refused                           | state machine             |
| I25 | Busy                            | another connection holds the lock                 | reserve with a short timeout     | nothing                                                                | `STORAGE` error, nothing sent     | fail closed               |
| I26 | Reservation token (D1)          | clearance without a reservation                   | cloud send                       | —                                                                      | refused by the transport          | no bypass                 |

### 12.4 Concurrency and cross-process tests

| ID  | Scenario                                                              | Expected                                                                | Notes                                                                                                                                                     |
| --- | --------------------------------------------------------------------- | ----------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| X1  | Two connections reserve the last remainder                            | exactly one admitted                                                    | deterministic                                                                                                                                             |
| X2  | N child processes (e.g. 8 × 6) after a start barrier, small day limit | total ≤ limit; admitted = ⌊limit / reservation⌋ when no busy errors     | the simulation shows it works; it took about 1.5 s per run here                                                                                           |
| X3  | Mutation: read totals outside T1                                      | X2 must fail                                                            | the simulation overspent in 2/2 runs; keep the deterministic two-connection version (X1-mut) as the reliable detector, because races are timing-dependent |
| X4  | Seeded random sequence (fixed seed) against a shadow model            | 0 violations, 0 mismatches                                              | 16,000 operations in about 10 s here                                                                                                                      |
| X5  | Crash: child reserves, then `process.exit` before T2                  | `in_flight`, charged; recovery → unverified; second recovery is a no-op | verified in the simulation                                                                                                                                |
| X6  | Kill during T1 (SIGKILL on POSIX; `TerminateProcess` on Windows)      | either both rows or neither                                             | hard to time reliably; use a hook that pauses inside T1 (test-only), or accept SQLite atomicity plus a test after the fact                                |

### 12.5 Mutation tests

Each must make at least one test fail:

1. drop the T, D or M check (three mutations);
2. `≤` → `<`;
3. ceil → floor in `ceilDiv`, and in the margin;
4. drop the margin;
5. price per token with truncation;
6. release on timeout;
7. settle twice (remove the compare-and-set);
8. drop UNIQUE;
9. local-date period keys;
10. `≤` → `<` in the effective-date check, and ignore future dates;
11. skip `cloud.enabled` in the gate policy, and separately in T1;
12. skip the clock check;
13. settle at the current price, not the snapshot;
14. allow a local ledger row;
15. recovery releases instead of booking unverified;
16. read totals outside the transaction;
17. drop the 1,500 output cap (D2).

Run them manually, as in Phase 3; there is no mutation framework, since that would be a dependency.

### 12.6 Configuration validation tests

| ID  | Input                                                          | Expected                                        |
| --- | -------------------------------------------------------------- | ----------------------------------------------- |
| K1  | No `cloud`, `budget` or `pricing` sections                     | defaults: cloud off, approved limits, no prices |
| K2  | Price as a YAML number                                         | refused with a "quote it" hint                  |
| K3  | Seven decimals, exponent, negative                             | refused                                         |
| K4  | Duplicate (provider, model, date)                              | refused                                         |
| K5  | Price for a local provider; price for an unknown provider id   | refused                                         |
| K6  | Invalid date `2026-02-30`                                      | refused                                         |
| K7  | task > day or day > month                                      | refused (P18)                                   |
| K8  | A limit above the approved default                             | per Q-8                                         |
| K9  | An `AMOS_*` environment variable trying to set budget or cloud | ignored and reported by doctor                  |
| K10 | Unknown keys under `budget`                                    | refused (strict)                                |

### 12.7 Privacy-boundary tests

| ID  | Scenario                                                            | Expected                                                 |
| --- | ------------------------------------------------------------------- | -------------------------------------------------------- |
| P-a | `local_only` to a cloud provider with cloud on and budget available | gate denies; **no reservation is made** (gate before T1) |
| P-b | `personal` without `allowPersonalData`                              | denied; no reservation                                   |
| P-c | `public` with a registered secret in the body                       | denied by the secret scan; no reservation                |
| P-d | Unlabelled item                                                     | denied                                                   |
| P-e | Boundary test: no SQL outside `src/storage/`                        | passes with the new modules                              |
| P-f | Static: no `parseFloat`/`Number(` on money in `src/budget/`         | passes                                                   |

### 12.8 Platform notes (hard to make reliable)

- **Windows sync speed:** CI run 47165590284 showed one test with 300 auto-committed writes swing
  from 1.4 s to 5.6 s. Phase 4 tests must:
  - batch their setup writes in one transaction;
  - give the cross-process tests explicit timeouts of 30 s or more;
  - keep N small (8 processes × 6).
- **Child-process `TZ`:** on Windows, Node honours `TZ` for `Date` local formatting in recent
  versions, but the test should assert _no difference_, which is robust either way.
- **Killing a child inside a transaction:** timing is unreliable on both platforms; prefer a test-only
  pause point (X6).
- **File locking:** SQLite locking on Windows uses `LockFileEx`, and WAL works on local disks only.
  Tests must use a local temp dir, not a network drive.
- **Cleanup:** Windows refuses to delete open database files (`EPERM`; seen in this review's scratch
  run). Tests must close every connection before deleting temp dirs.

---

## 13. Recommended implementation order

The plan's order is 4a → 4f. It is sound in principle: pure logic, then config, then schema, then
repositories, then the guard. **[Recommend] changes, each for a stated technical reason:**

1. **4a (money, periods, estimator):** unchanged. Include the D2 output-cap helper and the P5
   revision, because they are pure.
2. **4b (config and opt-in):** unchanged, but the gate-policy change (P9) should land **with** its
   tests in the same step. It changes `providerPolicies`, which `doctor` and the gate both use; Phase
   1–2 tests that build policies must still pass.
3. **4c (migration 3):** add the D8 trigger and the extra CHECKs here. Once migration 3 is released its
   hash is frozen, so **every** constraint must be final before the push. **Dependency:** no push
   between 4c and the end of 4f, as planned ("one push at the end").
4. **4d (repositories):** T1, T2, T3 and the D6 refusal commit.
5. **4e (guard):** add the **reservation token (D1)** here, even if the transport enforcement waits for
   Phase 5 (Q-1). Recovery restructuring (D4) belongs here, and it touches Phase 3's
   `markRunningInterrupted`: run the full Phase 3 suite.
6. **4f (security tests and docs):** concurrency, mutation and platform tests. Docs: the new ADR, with
   the next free number after ADR-037, plus STORAGE.md, STATUS.md, the plan and the launch gate.

**Unsafe sequences to avoid:**

- pushing migration 3 before the repository tests exist, because the hash freezes;
- landing P9 without I1/I2;
- landing `runMeteredRequest` without the output cap (D2), even unused.

**Before Phase 4 starts:** fix the flaky Windows test (section 2), so a red CI on the Phase 4 push
cannot be mistaken for a Phase 4 failure.

---

## 14. Identified defects and mitigations

These are all defects in the **plan** (unimplemented), except D9.

| ID  | Severity | Defect                                                             | Scenario                                                                       | Expected behaviour                           | Proposed correction                                                                                     |
| --- | -------- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------ | -------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| D1  | High     | Budget not bound to the transport                                  | A Phase 5 provider calls `authorizeForProvider` and then `HttpClient` directly | No cloud byte without a live reservation     | Unforgeable `BudgetReservation` token; the transport (or the gate, for cloud) requires it (Q-1)         |
| D2  | High     | Output limit not tied to the reservation                           | Request with `maxOutputTokens: 4096`, reservation assumes 1,500                | Output capped at 1,500 per request (ADR-029) | The guard caps or refuses above 1,500; test U18; mutation 17                                            |
| D3  | Medium   | Recovery settles requests of a live process                        | A second process starts and runs recovery while the first is streaming         | Only orphaned requests are recovered         | Precondition: the single-instance lock; document and test in Phase 8                                    |
| D4  | Medium   | P17 cannot nest `transaction()`                                    | `recoverRequests` inside `markRunningInterrupted`                              | One atomic recovery, or a documented order   | `recoverAtStartup` with non-transactional helpers, or two ordered transactions; select by request state |
| D5  | Medium   | Unbounded reported token counts                                    | Provider reports 10¹² tokens                                                   | Defined, logged, never below the reservation | Bound counts at settlement; anomaly rule (Q-6); test I22                                                |
| D6  | Medium   | Refusal transaction semantics unclear                              | T1 refuses; the task must become failed/`budget`                               | Refusal recorded with the totals as seen     | T1 commits the transition and event on refusal                                                          |
| D7  | Low–Med  | Forward clock jump locks out cloud                                 | Clock set to January, then corrected                                           | Visible reason and an owner remedy           | Doctor diagnostic; owner decides the remedy (Q-7)                                                       |
| D8  | Low      | Settle amount not tied to its inputs in the database               | An arithmetic bug writes a wrong delta                                         | Refused write                                | Store `settled_uusd`; consistency trigger                                                               |
| D9  | Low (CI) | Flaky Windows test in Phase 3 (exists in the repository)           | `store.test.ts` 300 auto-commits took 5.6 s, over the 5 s timeout              | CI green unless something regressed          | Batch the inserts in one transaction or set a timeout; re-run CI; note in STATUS                        |
| D10 | Medium   | Estimator may undercount random strings, emoji and non-CJK scripts | Base64 or hex-heavy tool result; emoji-heavy chat                              | Conservative estimate ≥ reported             | P5 revision (UTF-8 bytes for non-CJK non-ASCII; ⌈/2⌉ for hex and base64); calibration fixture           |

**Calculations that failed:** none of the plan's. Two checks in this review's own scripts failed on
the first run because of mistakes in the scripts, not the design:

- a float-hazard example that happens to be exact (`0.07 × 1e6`), replaced by `0.001001`;
- a test-order mistake that spent the day budget before the "day exact fit" check.

Both were corrected and re-run. A cleanup step also hit `EPERM` on Windows because of unclosed
connections (section 12.8).

---

## 15. Questions requiring owner decisions

| #    | Question                                                                                                                                    | Recommendation                                                                                    |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| Q-1  | Bind cloud sends to a live reservation (D1): in Phase 4 (token and transport check) or Phase 5 (first cloud provider)?                      | The token in Phase 4, the transport enforcement in Phase 4 too, since `HttpClient` exists already |
| Q-2  | Approve the D2 rule: cap `maxOutputTokens` at 1,500 in the guard (send `min`), or refuse larger requests?                                   | Send `min(requested, 1500)`, local and cloud                                                      |
| Q-3  | Price staleness: warn after how many days with no newer price (P3)? Or keep no warning?                                                     | Warn in doctor after 90 days; never block                                                         |
| Q-4  | P4: reserve the full 1,500 always (ADR literal) or `min(requested, 1500)`?                                                                  | Full 1,500 (no policy change)                                                                     |
| Q-5  | P5: accept the revised estimator (UTF-8 bytes for non-CJK non-ASCII, ⌈/2⌉ for hex and base64), knowing it refuses some long inputs earlier? | Yes, with calibration in Phase 6                                                                  |
| Q-6  | Absurd or anomalous reported usage (D5, P15): settle as reported (could be enormous), or keep the reservation unverified and log?           | Counts above bounds: keep unverified **and** log; in-bounds anomalies: settle as reported and log |
| Q-7  | Forward-clock lock-out remedy (D7): wait it out, or an explicit owner command that records an audited "clock reset" marker?                 | Wait it out in M1; doctor explains; a command later if needed                                     |
| Q-8  | P8: may config raise limits above the approved defaults? ADR-029 says "all configurable".                                                   | Allow, with a startup warning and an audit event; or amend ADR-029 if you want a hard ceiling     |
| Q-9  | P13: switch Ollama's client-side stop to the Phase 4 estimator now (as ADR-035/036 imply) or defer with a dated note?                       | Switch in Phase 4 (small, local-only)                                                             |
| Q-10 | P17: one atomic startup recovery (touches Phase 3 code) or two ordered transactions?                                                        | One atomic `recoverAtStartup`                                                                     |
| Q-11 | Can a cloud reservation be 0 µUSD (a price of 0, e.g. a free tier)? The proposed CHECK requires > 0.                                        | Allow a 0 price only explicitly (`"0"`), reserve a minimum of 1 µUSD so the ledger row exists     |
| Q-12 | Accept `AMOS_DATA_DIR` or database deletion as a known budget reset (section 9), documented in the new ADR?                                 | Yes, documented; the console limit is the backstop                                                |
| Q-13 | Fix the flaky Phase 3 Windows test (D9) before Phase 4?                                                                                     | Yes, as a separate small commit                                                                   |

Q-1, Q-2, Q-6 and Q-8 matter most, since they decide behaviour that is hard to change after
migration 3 is released.

---

## 16. Final readiness assessment

**Ready to implement after owner review.** The accounting core (P1, P6, P10–P12, P16, P18) is verified
by independent arithmetic and SQLite simulation. Before writing code, the plan should absorb:

1. D1 (reservation token), D2 (output cap) and D3/D4 (recovery precondition and structure);
2. the answers to Q-1, Q-2, Q-6 and Q-8;
3. the constraint additions in P10 and D8, because migration 3 is frozen once released;
4. the flaky-test fix (D9), so Phase 4's CI result is readable.

**Not established by this review:**

- real tokenizer accuracy (P5);
- provider usage reporting and reasoning-token behaviour (Phase 5/6);
- behaviour on the ThinkPad. The simulation ran on Windows only; the project's CI and laptop runs will
  cover Linux once tests exist.

**Evidence produced (scratch, outside the repository, not committed):**

| File (scratchpad `p4/`)  | What it checks                                                                                                                 | Result                                          |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------- |
| `arith.mjs`              | parsing, margin, rounding, worked examples, boundaries, overflow                                                               | 78/78 passed                                    |
| `ledger.mjs`             | a model of the proposed schema, T1/T2/T3 and two mutations (not project code)                                                  | library                                         |
| `sim.mjs` + `worker.mjs` | constraints, boundaries, periods, clock, interleaving, busy, seeded random (seed 20261204), 8-process race, crash and recovery | 38/38 passed; the mutation overspent (detected) |
| `estimator.mjs`          | proposed heuristic against the UTF-8 byte bound                                                                                | informational; **not** an accuracy measurement  |

The scripts lived in a temporary session directory on the development PC, outside the
repository, and were not committed. Phase 4's real test suite (ADR-038) supersedes them.

**Phase 4 is not implemented. No source, test, configuration, schema, dependency or ADR was changed.
No provider was called, and nothing was committed or pushed.**
