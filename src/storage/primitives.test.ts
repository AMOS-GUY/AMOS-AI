/**
 * M1a phase 3a: connection hardening, transaction safety, integrity check and migration guards.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { tempDir } from "../../tests/helpers.ts";
import { AmosError } from "../core/errors.ts";
import { currentVersion, type Migration, migrate, migrationHash } from "./migrate.ts";
import { MIGRATIONS } from "./migrations.ts";
import { assertIntegrity, type Database, openDatabase, transaction } from "./sqlite.ts";

const pragma = (db: Database, name: string) =>
  (db.prepare(`PRAGMA ${name}`).get() as Record<string, unknown>)[name];

describe("connection hardening", () => {
  it("applies secure_delete, synchronous=FULL, trusted_schema=OFF to a file database", () => {
    const db = openDatabase(path.join(tempDir(), "amos.db"));
    expect(pragma(db, "secure_delete")).toBe(1);
    expect(pragma(db, "synchronous")).toBe(2);
    expect(pragma(db, "trusted_schema")).toBe(0);
    expect(pragma(db, "journal_mode")).toBe("wal");
    db.close();
  });

  it("applies secure_delete to read-only connections too", () => {
    const file = path.join(tempDir(), "amos.db");
    openDatabase(file).close();
    const ro = openDatabase(file, { readOnly: true });
    expect(pragma(ro, "secure_delete")).toBe(1);
    ro.close();
  });

  it("refuses schema-corrupting statements (defensive mode)", () => {
    const db = openDatabase(":memory:");
    db.exec("CREATE TABLE t (x INTEGER) STRICT");
    db.exec("PRAGMA writable_schema = ON");
    expect(() => db.exec("UPDATE sqlite_master SET sql = 'garbage' WHERE name = 't'")).toThrow();
    db.close();
  });

  it("refuses to load extensions", () => {
    const db = openDatabase(":memory:");
    expect(() => db.loadExtension("anything")).toThrow(/not allowed/);
    db.close();
  });
});

describe("transaction()", () => {
  function table(): Database {
    const db = openDatabase(":memory:");
    db.exec("CREATE TABLE t (x INTEGER NOT NULL) STRICT");
    return db;
  }
  const count = (db: Database) =>
    (db.prepare("SELECT COUNT(*) AS n FROM t").get() as { n: number }).n;

  it("commits a synchronous callback and returns its result", () => {
    const db = table();
    expect(transaction(db, () => db.prepare("INSERT INTO t VALUES (1)").run().changes)).toBe(1);
    expect(count(db)).toBe(1);
    expect(db.isTransaction).toBe(false);
    db.close();
  });

  it("refuses an async callback and rolls back what it did before its first await", async () => {
    const db = table();
    const asyncFn = async () => {
      db.prepare("INSERT INTO t VALUES (1)").run();
      await Promise.resolve();
    };
    // @ts-expect-error -- the signature rejects promise-returning callbacks at compile time too
    expect(() => transaction(db, asyncFn)).toThrow(/must be synchronous/);
    await Promise.resolve();
    expect(count(db)).toBe(0);
    expect(db.isTransaction).toBe(false);
    db.close();
  });

  it("refuses a callback returning any thenable", () => {
    const db = table();
    // biome-ignore lint/suspicious/noThenProperty: a thenable is exactly what this test needs
    const thenable = { then: () => undefined };
    expect(() => transaction(db, () => thenable)).toThrow(AmosError);
    expect(db.isTransaction).toBe(false);
    db.close();
  });

  it("refuses to nest transactions and leaves the outer one intact", () => {
    const db = table();
    expect(() =>
      transaction(db, () => {
        db.prepare("INSERT INTO t VALUES (1)").run();
        transaction(db, () => 0);
      }),
    ).toThrow(/already open/);
    expect(count(db)).toBe(0);
    expect(db.isTransaction).toBe(false);
    db.close();
  });

  it("rolls back when COMMIT fails (deferred foreign key) and reports the COMMIT error", () => {
    const db = openDatabase(":memory:");
    db.exec(`CREATE TABLE p (id INTEGER PRIMARY KEY) STRICT;
             CREATE TABLE c (pid INTEGER REFERENCES p(id) DEFERRABLE INITIALLY DEFERRED) STRICT;`);
    expect(() => transaction(db, () => db.prepare("INSERT INTO c VALUES (5)").run())).toThrow(
      /FOREIGN KEY/,
    );
    expect(db.isTransaction).toBe(false);
    expect(db.prepare("SELECT COUNT(*) AS n FROM c").get()).toEqual({ n: 0 });
    db.close();
  });

  it("does not attempt a rollback when SQLite already ended the transaction", () => {
    const real = table();
    const statements: string[] = [];
    const db = new Proxy(real, {
      get(target, prop) {
        if (prop === "exec") {
          return (sql: string) => {
            statements.push(sql);
            return target.exec(sql);
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const original = new Error("original");
    expect(() =>
      transaction(db, () => {
        db.prepare("INSERT INTO t VALUES (1)").run();
        db.exec("ROLLBACK");
        throw original;
      }),
    ).toThrow(original);
    expect(count(real)).toBe(0);
    // Only the callback's own ROLLBACK ran: transaction() saw isTransaction === false.
    expect(statements).toEqual(["BEGIN IMMEDIATE", "ROLLBACK"]);
    real.close();
  });

  it("throws the original error when the rollback also fails", () => {
    const real = table();
    const failingRollback = new Proxy(real, {
      get(target, prop) {
        if (prop === "exec") {
          return (sql: string) => {
            if (sql === "ROLLBACK") throw new Error("rollback failed");
            return target.exec(sql);
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const original = new Error("the real problem");
    expect(() =>
      transaction(failingRollback, () => {
        throw original;
      }),
    ).toThrow(original);
    real.exec("ROLLBACK");
    real.close();
  });
});

describe("integrity check", () => {
  it("passes on a healthy database", () => {
    const db = openDatabase(path.join(tempDir(), "amos.db"));
    expect(() => assertIntegrity(db, "amos.db")).not.toThrow();
    db.close();
  });

  it("refuses a corrupted database file", () => {
    const file = path.join(tempDir(), "amos.db");
    const db = openDatabase(file);
    db.exec("CREATE TABLE t (body TEXT NOT NULL) STRICT");
    const insert = db.prepare("INSERT INTO t VALUES (?)");
    // One commit (one disk sync) instead of 200; see store.test.ts.
    transaction(db, () => {
      for (let i = 0; i < 200; i++) insert.run("x".repeat(200));
    });
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    db.close();
    // Overwrite a table page (not the header page) with garbage.
    const fd = fs.openSync(file, "r+");
    fs.writeSync(fd, Buffer.alloc(4096, 0xa5), 0, 4096, 4096 * 2);
    fs.closeSync(fd);
    const check = () => {
      const damaged = openDatabase(file);
      try {
        assertIntegrity(damaged, file);
      } finally {
        damaged.close();
      }
    };
    expect(check).toThrow(AmosError);
    expect(check).toThrow(/integrity check|Cannot/);
  });
});

describe("migration guards", () => {
  it("reads the version of a fresh database without writing to it", () => {
    const file = path.join(tempDir(), "amos.db");
    openDatabase(file).close();
    const ro = openDatabase(file, { readOnly: true });
    expect(currentVersion(ro)).toBe(0);
    expect(ro.prepare("SELECT COUNT(*) AS n FROM sqlite_master").get()).toEqual({ n: 0 });
    ro.close();
  });

  it("refuses a released migration whose SQL was edited", () => {
    const sql = "CREATE TABLE a (x INTEGER) STRICT";
    const released: Migration = { id: 1, name: "a", sql, sha256: migrationHash(sql) };
    const db = openDatabase(":memory:");
    expect(() => migrate(db, [{ ...released, sql: `${sql} -- edited` }])).toThrow(/was edited/);
    expect(currentVersion(db)).toBe(0);
    expect(migrate(db, [released]).applied).toEqual([1]);
    db.close();
  });

  it("rolls back a migration that leaves foreign-key violations", () => {
    const db = openDatabase(":memory:");
    const list: Migration[] = [
      { id: 1, name: "p", sql: "CREATE TABLE p (id INTEGER PRIMARY KEY) STRICT" },
      {
        id: 2,
        name: "bad_fk",
        sql: `PRAGMA defer_foreign_keys = ON;
              CREATE TABLE c (pid INTEGER REFERENCES p(id)) STRICT;
              INSERT INTO c VALUES (42);`,
      },
    ];
    let thrown: unknown;
    try {
      migrate(db, list);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(AmosError);
    expect((thrown as AmosError).message).toMatch(/Migration 2 \(bad_fk\) failed/);
    // Caught by AMOS's own foreign_key_check before COMMIT, not left to the commit to notice.
    expect(String((thrown as AmosError).cause)).toMatch(/left foreign-key violations/);
    expect(currentVersion(db)).toBe(1);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'c'").get()).toBeUndefined();
    db.close();
  });

  it("freezes every released AMOS migration with the hash of its SQL", () => {
    for (const m of MIGRATIONS) {
      expect(m.sha256, `migration ${m.id} (${m.name})`).toBe(migrationHash(m.sql));
    }
  });
});
