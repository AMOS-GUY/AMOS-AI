/**
 * SEC-02 regression tests: directories above AMOS's data/log directories.
 *
 * The rule tests (pure) run on every OS. The filesystem scenarios are POSIX-only: they are skipped
 * on Windows and run in Ubuntu CI and on the laptop. All scenarios use isolated temporary
 * directories; no real user directory is touched.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { Capture, isWindows, tempDir } from "../../tests/helpers.ts";
import { runCli } from "../cli/main.ts";
import { AmosError } from "../core/errors.ts";
import { openDatabase } from "../storage/sqlite.ts";
import {
  type AncestorFacts,
  ancestorChain,
  ensurePrivateDir,
  unsafeAncestorReason,
} from "./private-fs.ts";

const ME = 1000;
const OTHER = 1001;
const dir = (uid: number, mode: number, childUid: number | null = ME): AncestorFacts => ({
  path: "/x",
  uid,
  mode: 0o40000 | mode,
  childUid,
});

describe("unsafeAncestorReason (pure, all platforms)", () => {
  it("accepts directories owned by the user or root that others cannot write", () => {
    for (const facts of [
      dir(ME, 0o755),
      dir(ME, 0o700),
      dir(0, 0o755),
      dir(0, 0o711),
      dir(ME, 0o750),
    ]) {
      expect(unsafeAncestorReason(facts, ME)).toBeNull();
    }
  });

  it("refuses directories owned by another (non-root) user, whatever their mode", () => {
    expect(unsafeAncestorReason(dir(OTHER, 0o755), ME)).toMatch(/owned by another user/);
    expect(unsafeAncestorReason(dir(OTHER, 0o700), ME)).toMatch(/owned by another user/);
  });

  it("refuses group- or world-writable directories without the sticky bit", () => {
    for (const mode of [0o775, 0o757, 0o777, 0o770]) {
      expect(unsafeAncestorReason(dir(ME, mode), ME)).toMatch(/could replace the directory below/);
      expect(unsafeAncestorReason(dir(0, mode), ME)).toMatch(/could replace/);
    }
  });

  it("accepts sticky shared directories (like /tmp) only when the entry below is ours or root's", () => {
    expect(unsafeAncestorReason(dir(0, 0o1777, ME), ME)).toBeNull();
    expect(unsafeAncestorReason(dir(0, 0o1777, 0), ME)).toBeNull();
    expect(unsafeAncestorReason(dir(0, 0o1777, OTHER), ME)).toMatch(/owned by another user/);
    expect(unsafeAncestorReason(dir(0, 0o1777, null), ME)).toMatch(/owned by another user/);
  });

  it("fails closed when a directory could not be inspected", () => {
    expect(unsafeAncestorReason({ path: "/x", error: "EACCES" }, ME)).toMatch(
      /could not be checked \(EACCES\)/,
    );
  });

  it("lists every ancestor up to the root, nearest first", () => {
    const root = path.parse(process.cwd()).root;
    const target = path.join(root, "a", "b", "c");
    expect(ancestorChain(target)).toEqual([path.join(root, "a", "b"), path.join(root, "a"), root]);
    expect(ancestorChain(root)).toEqual([]);
  });
});

const mode = (p: string) => fs.statSync(p).mode & 0o7777;

function expectRefused(fn: () => unknown, ancestor: string): AmosError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(AmosError);
    expect((error as AmosError).code).toBe("INSECURE_PERMISSIONS");
    expect((error as AmosError).message).toContain(`directory above it: ${ancestor}`);
    return error as AmosError;
  }
  throw new Error("expected INSECURE_PERMISSIONS");
}

describe.skipIf(isWindows)("ancestor checks on a real filesystem (POSIX)", () => {
  it("accepts a normal private location (temp dir under the sticky /tmp)", () => {
    const base = tempDir();
    expect(() => ensurePrivateDir(path.join(base, "share", "amos"))).not.toThrow();
    openDatabase(path.join(base, "share", "amos", "amos.db")).close();
  });

  it("refuses a data dir under a world-writable parent, creates nothing there, changes no permissions", () => {
    const shared = path.join(tempDir(), "shared");
    fs.mkdirSync(shared);
    fs.chmodSync(shared, 0o777);
    const error = expectRefused(() => openDatabase(path.join(shared, "amos", "amos.db")), shared);
    expect(error.hint).toContain("does not change directories it did not create");
    expect(fs.readdirSync(shared)).toEqual([]); // the pre-check ran before mkdir
    expect(mode(shared)).toBe(0o777);
  });

  it("refuses an unsafe directory several levels up, not just the parent", () => {
    const top = path.join(tempDir(), "top");
    const deep = path.join(top, "a", "b");
    fs.mkdirSync(deep, { recursive: true, mode: 0o700 });
    fs.chmodSync(top, 0o777);
    expectRefused(() => ensurePrivateDir(path.join(deep, "amos")), top);
    expect(mode(top)).toBe(0o777);
  });

  it("refuses a group-writable parent", () => {
    const groupDir = path.join(tempDir(), "group");
    fs.mkdirSync(groupDir);
    fs.chmodSync(groupDir, 0o770);
    expectRefused(() => ensurePrivateDir(path.join(groupDir, "amos")), groupDir);
  });

  it("accepts a sticky shared parent when the data dir inside it is ours", () => {
    const sticky = path.join(tempDir(), "sticky");
    fs.mkdirSync(sticky);
    fs.chmodSync(sticky, 0o1777);
    expect(() => ensurePrivateDir(path.join(sticky, "amos"))).not.toThrow();
    expect(mode(path.join(sticky, "amos"))).toBe(0o700);
    expect(mode(sticky)).toBe(0o1777);
  });

  it("follows symlinked components: an unsafe real parent is refused", () => {
    const shared = path.join(tempDir(), "shared");
    fs.mkdirSync(path.join(shared, "real"), { recursive: true, mode: 0o700 });
    fs.chmodSync(shared, 0o777);
    const link = path.join(tempDir(), "link");
    fs.symlinkSync(path.join(shared, "real"), link);
    expectRefused(() => ensurePrivateDir(path.join(link, "amos")), shared);
  });

  it("keeps the existing leaf-directory protection (0755 data dir still refused)", () => {
    const open = path.join(tempDir(), "open");
    fs.mkdirSync(open);
    fs.chmodSync(open, 0o755);
    expect(() => ensurePrivateDir(open)).toThrow(/is not private/);
  });

  it("doctor reports an unsafe ancestor of the data dir as FAIL, even before the dir exists", () => {
    const root = tempDir();
    const shared = path.join(root, "shared");
    fs.mkdirSync(shared);
    fs.chmodSync(shared, 0o777);
    const env = {
      AMOS_CONFIG_DIR: path.join(root, "config"),
      AMOS_DATA_DIR: path.join(shared, "amos"),
      AMOS_STATE_DIR: path.join(root, "state"),
    };
    const stdout = new Capture();
    const stderr = new Capture();
    const code = runCli(
      ["doctor"],
      { env, platform: process.platform, homeDir: root },
      {
        stdout: stdout as never,
        stderr: stderr as never,
      },
    );
    expect(code).toBe(1);
    expect(stdout.text).toMatch(/\[FAIL\] data dir .*directory above it/);
    expect(fs.existsSync(path.join(shared, "amos"))).toBe(false); // doctor creates nothing
  });
});
