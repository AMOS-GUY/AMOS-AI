/**
 * M1a phase 3e: opening the store, integrity refusal and pre-migration snapshots (D6, D11).
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { tempDir } from "../../tests/helpers.ts";
import { AmosError } from "../core/errors.ts";
import { currentVersion, type Migration } from "./migrate.ts";
import { MIGRATIONS } from "./migrations.ts";
import { openDatabase, transaction } from "./sqlite.ts";
import { openStore, snapshotFileName } from "./store.ts";

const posixOnly = process.platform === "win32" ? it.skip : it;
const AT = new Date("2026-12-03T10:15:30.123Z");
const v1: Migration[] = [
  { id: 1, name: "notes", sql: "CREATE TABLE notes (body TEXT NOT NULL) STRICT" },
];
const v2: Migration[] = [
  ...v1,
  { id: 2, name: "tags", sql: "CREATE TABLE tags (name TEXT NOT NULL) STRICT" },
];

function setup() {
  const dir = tempDir();
  const data = path.join(dir, "data");
  return { file: path.join(data, "amos.db"), snapshotDir: path.join(data, "snapshots") };
}

/** A database at schema 1 holding one note. */
async function existingV1(file: string, snapshotDir: string) {
  const { db } = await openStore({ file, snapshotDir, migrations: v1 });
  db.prepare("INSERT INTO notes VALUES (?)").run("第一章笔记");
  db.close();
}

describe("openStore", () => {
  it("creates and migrates a fresh database without a snapshot", async () => {
    const { file, snapshotDir } = setup();
    const store = await openStore({ file, snapshotDir });
    expect(store.migration.version).toBe(MIGRATIONS.length);
    expect(store.snapshot).toBeNull();
    expect(fs.existsSync(snapshotDir)).toBe(false);
    store.db.close();
  });

  it("does not snapshot when nothing needs migrating", async () => {
    const { file, snapshotDir } = setup();
    await existingV1(file, snapshotDir);
    const store = await openStore({ file, snapshotDir, migrations: v1, now: () => AT });
    expect(store.snapshot).toBeNull();
    store.db.close();
  });

  it("refuses a damaged database before migrating or snapshotting it", async () => {
    const { file, snapshotDir } = setup();
    const { db } = await openStore({ file, snapshotDir, migrations: v1 });
    const insert = db.prepare("INSERT INTO notes VALUES (?)");
    // One transaction, not 300: with synchronous = FULL every commit is a disk sync, and 300 of
    // them took up to 5.6 s on the Windows CI runner (run 47165590284). Only the data matters here.
    transaction(db, () => {
      for (let i = 0; i < 300; i++) insert.run("x".repeat(200));
    });
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    db.close();
    const fd = fs.openSync(file, "r+");
    fs.writeSync(fd, Buffer.alloc(4096, 0x5a), 0, 4096, 4096 * 3);
    fs.closeSync(fd);
    await expect(openStore({ file, snapshotDir, migrations: v2 })).rejects.toThrow(AmosError);
    expect(fs.existsSync(snapshotDir)).toBe(false);
  });
});

describe("pre-migration snapshots (D6)", () => {
  it("writes a verified snapshot of the old schema before migrating", async () => {
    const { file, snapshotDir } = setup();
    await existingV1(file, snapshotDir);
    const store = await openStore({ file, snapshotDir, migrations: v2, now: () => AT });
    expect(store.migration.applied).toEqual([2]);
    expect(store.snapshot).toBe(path.join(snapshotDir, snapshotFileName(1, 2, AT)));
    expect(path.basename(store.snapshot as string)).toBe(
      "amos-schema1-to2-20261203T101530-123Z.db",
    );
    store.db.close();

    const copy = openDatabase(store.snapshot as string, { readOnly: true });
    expect(currentVersion(copy)).toBe(1);
    expect(copy.prepare("SELECT body FROM notes").all()).toEqual([{ body: "第一章笔记" }]);
    copy.close();
  });

  posixOnly("creates the snapshot 0600 inside a 0700 directory", async () => {
    const { file, snapshotDir } = setup();
    await existingV1(file, snapshotDir);
    const store = await openStore({ file, snapshotDir, migrations: v2, now: () => AT });
    store.db.close();
    expect(fs.statSync(snapshotDir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(store.snapshot as string).mode & 0o777).toBe(0o600);
  });

  it("never overwrites an existing snapshot: it aborts the migration instead", async () => {
    const { file, snapshotDir } = setup();
    await existingV1(file, snapshotDir);
    fs.mkdirSync(snapshotDir, { recursive: true, mode: 0o700 });
    const existing = path.join(snapshotDir, snapshotFileName(1, 2, AT));
    fs.writeFileSync(existing, "an older snapshot", { mode: 0o600 });
    await expect(openStore({ file, snapshotDir, migrations: v2, now: () => AT })).rejects.toThrow(
      /Cannot create the snapshot file.*The migration was not run/,
    );
    expect(fs.readFileSync(existing, "utf8")).toBe("an older snapshot");
    const db = openDatabase(file);
    expect(currentVersion(db)).toBe(1);
    db.close();
  });

  it("aborts the migration and removes its partial file when the copy fails", async () => {
    const { file, snapshotDir } = setup();
    await existingV1(file, snapshotDir);
    const failingBackup = async (_db: unknown, destination: string) => {
      fs.writeFileSync(destination, "half a copy");
      throw new Error("disk full");
    };
    await expect(
      openStore({ file, snapshotDir, migrations: v2, now: () => AT, backup: failingBackup }),
    ).rejects.toMatchObject({ code: "MIGRATION_FAILED" });
    expect(fs.readdirSync(snapshotDir)).toEqual([]);
    const db = openDatabase(file);
    expect(currentVersion(db)).toBe(1);
    db.close();
  });

  it("aborts the migration when the snapshot does not verify", async () => {
    const { file, snapshotDir } = setup();
    await existingV1(file, snapshotDir);
    const wrongCopy = async (_db: unknown, destination: string) => {
      const other = openDatabase(destination);
      other.exec("CREATE TABLE unrelated (x INTEGER) STRICT");
      other.close();
    };
    await expect(
      openStore({ file, snapshotDir, migrations: v2, now: () => AT, backup: wrongCopy }),
    ).rejects.toThrow(/snapshot failed/);
    expect(fs.readdirSync(snapshotDir)).toEqual([]);
  });

  it("aborts the migration when the snapshot directory is unusable", async () => {
    const { file, snapshotDir } = setup();
    await existingV1(file, snapshotDir);
    fs.writeFileSync(snapshotDir, "not a directory");
    await expect(openStore({ file, snapshotDir, migrations: v2, now: () => AT })).rejects.toThrow(
      /snapshot directory is not usable/,
    );
    const db = openDatabase(file);
    expect(currentVersion(db)).toBe(1);
    db.close();
  });

  it("restores: the documented procedure brings back the pre-migration database", async () => {
    const { file, snapshotDir } = setup();
    await existingV1(file, snapshotDir);
    const store = await openStore({ file, snapshotDir, migrations: v2, now: () => AT });
    store.db.prepare("INSERT INTO tags VALUES (?)").run("written after the upgrade");
    store.db.close();

    // docs/STORAGE.md "Restoring a snapshot": with AMOS stopped, move the database and its
    // -wal/-shm files aside, copy the snapshot in as amos.db (0600), start the older AMOS.
    const aside = path.join(path.dirname(file), "amos.db.broken");
    fs.mkdirSync(aside, { mode: 0o700 });
    for (const f of [file, `${file}-wal`, `${file}-shm`]) {
      if (fs.existsSync(f)) fs.renameSync(f, path.join(aside, path.basename(f)));
    }
    fs.copyFileSync(store.snapshot as string, file);
    fs.chmodSync(file, 0o600);

    const restored = await openStore({ file, snapshotDir, migrations: v1 });
    expect(restored.migration.version).toBe(1);
    expect(restored.db.prepare("SELECT body FROM notes").all()).toEqual([{ body: "第一章笔记" }]);
    expect(restored.db.prepare("SELECT name FROM sqlite_master WHERE name = 'tags'").get()).toBe(
      undefined,
    );
    restored.db.close();
  });
});
