# AMOS AI — Storage (M1a phases 3 and 4)

How AMOS stores conversations and tasks, what the database guarantees, and how to recover from a
bad upgrade. Decisions: [DECISIONS.md](DECISIONS.md) ADR-003, ADR-019, ADR-031, **ADR-037** and, for the budget tables, **ADR-038**.

**Status (2026-12-04): implemented and verified on Windows, in CI and on the ThinkPad (`5e11cab`); not
yet used by any command.** The daemon
(`amosd`, phase 8) will open the store at startup. Until then nothing creates `amos.db` on your
machine.

## Where the data lives

| File                    | Linux (default)                  | Notes                                         |
| ----------------------- | -------------------------------- | --------------------------------------------- |
| Database                | `~/.local/share/amos/amos.db`    | plus `amos.db-wal` / `amos.db-shm` while open |
| Pre-migration snapshots | `~/.local/share/amos/snapshots/` | one file per upgrade that changed the schema  |

`AMOS_DATA_DIR` moves both. On Linux, the directories are `0700` and the files `0600`. AMOS refuses
a directory others can access, an unsafe directory above it, and symbolic links (ADR-019, ADR-031).
Windows relies on your profile's permissions instead.

## What is stored

| Table            | Holds                                                                              | Rules the schema enforces                                                                                                                                                                |
| ---------------- | ---------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `conversations`  | one row per conversation                                                           | id format; UTC timestamp                                                                                                                                                                 |
| `tasks`          | one row per user message that started model work (ADR-023)                         | one of the 7 statuses; `reason` is a short code, never free text                                                                                                                         |
| `messages`       | user and assistant messages, each with a privacy label                             | label is `public`/`personal`/`local_only` (never `secret`); at most 256 KiB; one user message per task; a message's task must belong to the same conversation; messages cannot be edited |
| `task_events`    | every task status change, with time and reason code                                | cannot be edited or deleted                                                                                                                                                              |
| `model_requests` | one row per model request, local or cloud (phase 4)                                | token counts within the limits; cloud rows carry a price snapshot and a reservation equal to the formula; local rows carry no money; a finished row is final; never deleted              |
| `budget_ledger`  | cloud money only: one `reserve` and at most one `settle` row per request (phase 4) | append-only; each row must match its request; unverified settlements are 0; no rows for local requests                                                                                   |

Not stored: API keys or any registered secret value (content containing one is refused), input
refused as too large (ADR-034: the task is recorded as `failed` / `input_too_large`, the text is
not), message content in `model_requests` or the ledger (they hold counts, prices and amounts
only), and approvals (M2).

Assistant output is labelled with the most restrictive label of everything the model was given,
so it is never less private than its input. When a stream is cancelled or fails, the text received
so far is kept (marked incomplete) only if it passes the same checks as a complete answer. If AMOS
crashes mid-stream, nothing partial is stored and the task becomes `interrupted` at the next start.

## The budget ledger (phase 4)

Every model request gets a `model_requests` row before it is sent. For a cloud request, the
worst-case cost is reserved as a `budget_ledger` row in the **same transaction** that checks the
task, UTC day and UTC month limits. Two processes can't both fit into the same remainder. Spent
budget is simply the sum of the ledger rows, and an open reservation counts in full. When the
request ends, one `settle` row adjusts the reservation to the provider-reported cost. If there are
no reported counts it adds 0 (`unverified`), so the full reservation stays spent. Amounts are
integer micro-USD. Details and the reasons: ADR-038.

Restart recovery (`recoverAfterRestart`) marks requests whose process is gone as `interrupted`
and `unverified`, and interrupts their tasks, all in one transaction. It leaves alone requests of
the current process and of any process still running. Like everything here, nothing calls it yet:
it is wired to startup with the phase 8 daemon and its single-instance lock.

**Deleting `amos.db` or pointing `AMOS_DATA_DIR` at a new directory starts the budget from zero.**
This is a known limitation. A spending limit in each provider's own console is the backstop.

## Guarantees and their limits

- **Atomic:** a task's status never changes without its `task_events` record; an answer and the
  task's completion are written together.
- **Durable:** `synchronous = FULL` in WAL mode — a committed change survives a power loss.
- **Deleted data is overwritten:** `secure_delete = ON` for the whole database. Deleted content can
  still sit in the WAL file until a checkpoint, so any future delete feature must checkpoint after
  deleting. Phase 3 has no delete or retention feature.
- **Not encrypted.** Use full-disk encryption on the laptop (ADR-037, D9).
- **Integrity:** every start runs `PRAGMA quick_check`. A damaged database is refused, never used
  or repaired automatically.
- **Audit history is append-only for AMOS, not tamper-proof.** The triggers that block editing
  `task_events` and `messages` stop ordinary application code. Anyone who can run commands as your
  user can still edit the database file directly. Cryptographic hash chaining of the audit trail is
  planned for M6 (THREAT_MODEL T14).

## Snapshots before migrations

When AMOS starts with a database that needs schema migrations, it first copies the database with
SQLite's online backup API to:

```text
~/.local/share/amos/snapshots/amos-schema<from>-to<to>-<UTC time>.db
```

The file is created `0600` inside a `0700` directory, an existing file is never overwritten, and
the copy is checked (integrity and schema version) before anything is migrated. If any of that
fails, the partial copy is removed and **the migration does not run**; the database stays as it was.
A brand-new database needs no snapshot. Snapshots are never deleted automatically.

## Restoring a snapshot

Use this when an upgrade went wrong and you want the data as it was before it. Migrations are
forward-only, so the snapshot is used with the **previous** AMOS version.

1. Stop AMOS (`amosd`, once it exists).
2. Move the current database aside — all three files, so nothing is mixed:

   ```bash
   cd ~/.local/share/amos
   aside="broken-$(date -u +%Y%m%dT%H%M%SZ)"
   mkdir -m 700 "$aside"
   mv amos.db amos.db-wal amos.db-shm "$aside"/ 2>/dev/null   # -wal/-shm may not exist
   ```

3. Copy the snapshot in and keep it private:

   ```bash
   cp snapshots/amos-schema1-to2-20261203T101530-123Z.db amos.db
   chmod 600 amos.db
   ```

4. Start the AMOS version that matches the snapshot's `<from>` schema. It runs `quick_check` and
   opens the database as it was before the upgrade.

Keep the moved-aside files until you are sure you no longer need them; they may hold changes made
after the upgrade. This procedure is exercised by `src/storage/store.test.ts` ("restores").
