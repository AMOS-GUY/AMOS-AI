import fs from "node:fs";
import path from "node:path";
import { AmosError } from "../core/errors.ts";
import { ensurePrivateDir, securePrivateFilesIfPresent } from "../platform/private-fs.ts";
import {
  currentVersion,
  type Migration,
  type MigrationResult,
  migrate,
  validateMigrations,
} from "./migrate.ts";
import { MIGRATIONS } from "./migrations.ts";
import {
  assertIntegrity,
  backupDatabase,
  companionFiles,
  type Database,
  openDatabase,
} from "./sqlite.ts";

/**
 * Opening the AMOS database for use (M1a phase 3e, ADR-037). Not wired into any command yet; the
 * daemon (phase 8) will call this once at startup, before anything else touches the data.
 *
 * Order:
 *  1. `openDatabase`: private directory and file checks, hardened connection settings;
 *  2. `quick_check` (D11): a damaged database is refused, never used or repaired;
 *  3. if an existing database needs migrations, a private snapshot is written first (D6). If the
 *     snapshot cannot be written and verified, nothing is migrated;
 *  4. forward-only migrations.
 *
 * Restoring a snapshot is a manual owner action (docs/STORAGE.md).
 */

export interface OpenStoreOptions {
  readonly file: string;
  /** Private directory for pre-migration snapshots (AmosPaths.snapshotDir). */
  readonly snapshotDir: string;
  readonly now?: () => Date;
  /** Defaults to the AMOS schema; tests pass their own lists. */
  readonly migrations?: readonly Migration[];
  /** Test seam for the copy step; defaults to SQLite's online backup. */
  readonly backup?: (db: Database, destination: string) => Promise<void>;
}

export interface OpenedStore {
  readonly db: Database;
  readonly migration: MigrationResult;
  /** Path of the snapshot written before migrating, or null if none was needed. */
  readonly snapshot: string | null;
}

export async function openStore(options: OpenStoreOptions): Promise<OpenedStore> {
  const migrations = options.migrations ?? MIGRATIONS;
  validateMigrations(migrations);
  const db = openDatabase(options.file);
  try {
    assertIntegrity(db, options.file);
    const from = currentVersion(db);
    let snapshot: string | null = null;
    if (from > 0 && from < migrations.length) {
      snapshot = await writeSnapshot(db, {
        dir: options.snapshotDir,
        from,
        to: migrations.length,
        now: options.now ?? (() => new Date()),
        backup: options.backup ?? backupDatabase,
      });
    }
    const migration = migrate(db, migrations);
    return { db, migration, snapshot };
  } catch (error) {
    db.close();
    throw error;
  }
}

/** File name for a snapshot taken while migrating `from` → `to` at `at` (UTC). */
export function snapshotFileName(from: number, to: number, at: Date): string {
  const stamp = at.toISOString().replace(/[-:]/g, "").replace(".", "-");
  return `amos-schema${from}-to${to}-${stamp}.db`;
}

interface SnapshotPlan {
  readonly dir: string;
  readonly from: number;
  readonly to: number;
  readonly now: () => Date;
  readonly backup: (db: Database, destination: string) => Promise<void>;
}

async function writeSnapshot(db: Database, plan: SnapshotPlan): Promise<string> {
  const fail = (message: string, cause?: unknown) =>
    new AmosError("MIGRATION_FAILED", `${message} The migration was not run.`, {
      ...(cause === undefined ? {} : { cause }),
      details: { from: plan.from, to: plan.to },
      hint: "The database is unchanged. Check the snapshot directory and free disk space.",
    });

  try {
    ensurePrivateDir(plan.dir);
  } catch (error) {
    throw fail("The snapshot directory is not usable.", error);
  }
  const file = path.join(plan.dir, snapshotFileName(plan.from, plan.to, plan.now()));
  try {
    // "wx": create, private from the first byte, and fail if the name exists. An existing
    // snapshot is never overwritten.
    fs.closeSync(fs.openSync(file, "wx", 0o600));
  } catch (error) {
    throw fail(`Cannot create the snapshot file ${file}.`, error);
  }
  try {
    securePrivateFilesIfPresent([file]);
    await plan.backup(db, file);
    securePrivateFilesIfPresent([file, ...companionFiles(file)]);
    verifySnapshot(file, plan.from);
    return file;
  } catch (error) {
    // Only remove what this call created; never anything else in the directory.
    for (const f of [file, ...companionFiles(file)]) fs.rmSync(f, { force: true });
    throw fail("The pre-migration snapshot failed.", error);
  }
}

function verifySnapshot(file: string, expectedVersion: number): void {
  const copy = openDatabase(file, { readOnly: true });
  try {
    assertIntegrity(copy, file);
    const version = currentVersion(copy);
    if (version !== expectedVersion) {
      throw new AmosError("STORAGE", "The snapshot does not match the database it copies.", {
        details: { expectedVersion, version },
      });
    }
  } finally {
    copy.close();
  }
}
