import fs from "node:fs";
import path from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { AmosError } from "../core/errors.ts";
import {
  ensurePrivateDir,
  ensurePrivateFile,
  securePrivateFilesIfPresent,
} from "../platform/private-fs.ts";

/**
 * Thin wrapper around Node's built-in `node:sqlite` (ADR-003).
 *
 * Only this folder imports node:sqlite, so swapping to better-sqlite3 later would touch one place.
 */

export type Database = DatabaseSync;

export interface OpenOptions {
  readonly readOnly?: boolean;
}

/** SQLite's companion files for a database; they hold the same data as the database itself. */
export function companionFiles(file: string): string[] {
  return [`${file}-wal`, `${file}-shm`, `${file}-journal`];
}

/**
 * Open (creating if needed) a database file with AMOS's standard settings.
 *
 * File security (POSIX, see src/platform/private-fs.ts): the containing directory must be
 * private (created 0700, or refused if an existing one is open to others); the database file is
 * pre-created 0600 before SQLite touches it; existing database/WAL/SHM/journal files are tightened
 * to 0600. SQLite creates its -wal/-shm/-journal files with the database file's mode, so they
 * inherit 0600. Temporary tables and sort spills stay in memory (`temp_store = MEMORY`), so no
 * database content is written to the system temp directory.
 *
 * Hardening (M1a phase 3, ADR-037):
 *  - defensive mode: statements that can corrupt the file (writable_schema, …) are refused;
 *  - `trusted_schema = OFF`: SQL functions are never run from schema objects (views, triggers)
 *    unless SQLite marks them innocuous;
 *  - `secure_delete = ON` for the whole database (D2): freed pages are zeroed, so deleted content
 *    does not linger in the file (the WAL still holds it until a checkpoint);
 *  - `synchronous = FULL` (D5): a committed transaction survives a power loss, which the budget
 *    ledger needs. Extension loading stays off (node:sqlite's default).
 */
export function openDatabase(file: string, options: OpenOptions = {}): Database {
  const inMemory = file === ":memory:";
  if (!inMemory) {
    if (options.readOnly) {
      // Read-only callers never create anything, but still refuse insecure locations.
      if (!fs.existsSync(file)) {
        throw new AmosError("STORAGE", `Database ${file} does not exist.`);
      }
      ensurePrivateDir(path.dirname(file));
    } else {
      ensurePrivateDir(path.dirname(file));
      ensurePrivateFile(file);
    }
    securePrivateFilesIfPresent([file, ...companionFiles(file)]);
  }
  let db: Database;
  try {
    db = new DatabaseSync(file, { readOnly: options.readOnly ?? false });
  } catch (error) {
    throw new AmosError("STORAGE", `Cannot open database ${file}.`, { cause: error });
  }
  try {
    db.enableDefensive(true);
    db.exec("PRAGMA foreign_keys = ON");
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec("PRAGMA temp_store = MEMORY");
    db.exec("PRAGMA trusted_schema = OFF");
    db.exec("PRAGMA secure_delete = ON");
    expectPragma(db, "PRAGMA secure_delete", "secure_delete", 1);
    if (!inMemory && !options.readOnly) {
      // WAL: readers don't block the writer, and a crash mid-write cannot corrupt committed data.
      const row = db.prepare("PRAGMA journal_mode = WAL").get() as { journal_mode?: string };
      if (row.journal_mode !== "wal") {
        throw new AmosError("STORAGE", `SQLite refused WAL mode for ${file}.`, {
          details: { journalMode: row.journal_mode },
          hint: "The data directory may be on a filesystem without shared-memory support (e.g. a network drive).",
        });
      }
      db.exec("PRAGMA synchronous = FULL");
      expectPragma(db, "PRAGMA synchronous", "synchronous", 2);
    }
  } catch (error) {
    db.close();
    throw error instanceof AmosError
      ? error
      : new AmosError("STORAGE", `Cannot configure database ${file}.`, { cause: error });
  }
  return db;
}

function expectPragma(db: Database, query: string, column: string, expected: number): void {
  const row = db.prepare(query).get() as Record<string, unknown> | undefined;
  if (row?.[column] !== expected) {
    throw new AmosError("STORAGE", `SQLite did not accept ${query}.`, {
      details: { expected, actual: row?.[column] },
    });
  }
}

/** A callback result that is a promise (or promise-like). */
function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

/**
 * Run `fn` in one short, synchronous write transaction (`BEGIN IMMEDIATE`); roll back if it throws.
 *
 * - `fn` must be synchronous. A callback that returns a promise is refused and rolled back: with
 *   the synchronous node:sqlite API, any work after an `await` would run outside the transaction.
 * - Transactions do not nest. Starting one while another is open on the connection is refused.
 * - If the rollback itself fails, the original error is thrown, not the rollback's.
 */
export function transaction<T>(
  db: Database,
  fn: () => T extends PromiseLike<unknown> ? never : T,
): T {
  if (db.isTransaction) {
    throw new AmosError("STORAGE", "A transaction is already open on this connection.", {
      hint: "Transactions do not nest; do all the work in one transaction() call.",
    });
  }
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    if (isThenable(result)) {
      // Keep the abandoned promise from becoming an unhandled rejection.
      Promise.resolve(result).catch(() => {});
      throw new AmosError("STORAGE", "transaction() callbacks must be synchronous.", {
        hint: "Do any awaiting before or after the transaction, never inside it.",
      });
    }
    db.exec("COMMIT");
    return result as T;
  } catch (error) {
    if (db.isTransaction) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // SQLite may already have rolled back, or the connection is unusable. Either way the
        // original error is the one that explains what happened.
      }
    }
    throw error;
  }
}

/**
 * `PRAGMA quick_check` (D11). Throws STORAGE if SQLite reports any problem; AMOS then refuses to
 * start rather than run on (or "repair") a damaged database.
 */
export function assertIntegrity(db: Database, file: string): void {
  let rows: { quick_check?: unknown }[];
  try {
    rows = db.prepare("PRAGMA quick_check").all() as { quick_check?: unknown }[];
  } catch (error) {
    throw integrityError(file, ["quick_check could not run"], error);
  }
  const problems = rows.map((r) => String(r.quick_check)).filter((v) => v !== "ok");
  if (problems.length > 0 || rows.length === 0) throw integrityError(file, problems.slice(0, 5));
}

function integrityError(file: string, problems: string[], cause?: unknown): AmosError {
  return new AmosError("STORAGE", `The database ${file} failed its integrity check.`, {
    ...(cause === undefined ? {} : { cause }),
    details: { problems },
    hint: "AMOS will not use or repair it. Restore the newest snapshot (docs/STORAGE.md).",
  });
}

/**
 * Copy `db` into `destination` with SQLite's online backup API. The caller must create
 * `destination` first (empty, private, never an existing snapshot); see store.ts.
 */
export async function backupDatabase(db: Database, destination: string): Promise<void> {
  await backup(db, destination);
}

export interface SqliteCapabilities {
  readonly sqliteVersion: string;
  readonly fts5: boolean;
  readonly json: boolean;
  readonly strictTables: boolean;
}

/** Probe the SQLite build bundled with this Node binary (used by tests and `amos doctor`). */
export function sqliteCapabilities(): SqliteCapabilities {
  const db = new DatabaseSync(":memory:");
  try {
    const { v } = db.prepare("SELECT sqlite_version() AS v").get() as { v: string };
    return {
      sqliteVersion: v,
      fts5: succeeds(db, "CREATE VIRTUAL TABLE probe_fts USING fts5(body)"),
      json: succeeds(db, "SELECT json_extract('{\"a\":1}', '$.a')"),
      strictTables: succeeds(db, "CREATE TABLE probe_strict (x INTEGER) STRICT"),
    };
  } finally {
    db.close();
  }
}

function succeeds(db: Database, sql: string): boolean {
  try {
    db.exec(sql);
    return true;
  } catch {
    return false;
  }
}
