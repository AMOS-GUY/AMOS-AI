import fs from "node:fs";
import path from "node:path";
import { AmosError } from "../core/errors.ts";

/**
 * Owner-only directories and files for sensitive data (database, logs, later backups).
 *
 * Model (POSIX):
 *  - The *directory* is the real protection. It must be owned by the current user with no
 *    group/other permissions (0700). Then no other local user can list, read, create, replace or
 *    symlink-swap anything inside it, which also removes the race between a file being created
 *    and its mode being tightened.
 *  - Files inside are additionally kept at 0600 (defence in depth, and so copies made with
 *    permission-preserving tools stay private).
 *  - An existing directory that is too open is *refused*, never silently chmod-ed: it may be a
 *    folder the owner chose via AMOS_DATA_DIR, and changing its permissions would be a surprise.
 *    Files AMOS owns inside a verified private directory are tightened, because they are AMOS's
 *    own files and tightening can only reduce access.
 *
 * Windows: POSIX mode bits do not exist; Node's chmod only toggles read-only. AMOS relies on the
 * per-user ACLs of %LOCALAPPDATA% / %APPDATA%. These checks are skipped there (documented
 * limitation; Windows is a development platform, not the deployment target).
 */

export interface FileReport {
  readonly path: string;
  readonly created: boolean;
  /** Mode was wider than 0600 and was reduced. */
  readonly tightened: boolean;
}

const GROUP_OTHER = 0o077;

// Deliberately not a parameter: letting callers choose the platform would let one skip the checks.
const IS_WINDOWS = process.platform === "win32";

/** Why a mode is unacceptable for a private directory, or null if it is fine. Pure; any OS. */
export function insecureDirReason(mode: number): string | null {
  if ((mode & 0o700) !== 0o700) return "the owner lacks read/write/search permission";
  if ((mode & GROUP_OTHER) !== 0) {
    return `other users have access (mode ${(mode & 0o777).toString(8).padStart(3, "0")})`;
  }
  return null;
}

/**
 * Create `dir` (and missing parents) with 0700, or verify an existing one is private.
 * Throws INSECURE_PERMISSIONS with a fix-it hint when it is not.
 */
export function ensurePrivateDir(dir: string): void {
  // SEC-02: refuse before creating anything inside an unsafe location…
  if (!IS_WINDOWS) assertSafeAncestors(dir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (IS_WINDOWS) return;

  const stat = fs.statSync(dir);
  if (!stat.isDirectory()) {
    throw new AmosError("INSECURE_PERMISSIONS", `${dir} is not a directory.`);
  }
  assertOwned(stat, dir);
  const reason = insecureDirReason(stat.mode);
  if (reason) {
    throw new AmosError("INSECURE_PERMISSIONS", `${dir} is not private: ${reason}.`, {
      hint: `Run: chmod 700 "${dir}"  (or point AMOS at a directory only you can access)`,
      details: { mode: (stat.mode & 0o777).toString(8) },
    });
  }
  // …and check again once the directory exists, now including its real (symlink-resolved) path.
  assertSafeAncestors(dir);
}

/*
 * SEC-02 — ancestor directories.
 *
 * A private 0700 directory protects its contents only if nobody else can replace the directory
 * itself. Anyone who can write to ANY directory on the path to it (not only the parent) can rename
 * the entry below and substitute their own; the next path-based operation (SQLite creating a -wal
 * file, log rotation, a reopen) then lands in their tree. So every ancestor must be:
 *   - owned by the current user or by root (root is trusted: it can do anything anyway), and
 *   - not writable by group or others — unless it has the sticky bit (like /tmp), which stops
 *     others from renaming entries they do not own; then the entry below must be ours or root's.
 * Ancestors are checked on the path as given AND on its real path, so a symlinked component is
 * covered both where the link lives and where it points. AMOS never changes permissions of
 * directories it did not create; it refuses and explains.
 */

/** Facts about one ancestor directory, as collected from the filesystem. */
export type AncestorFacts =
  | {
      readonly path: string;
      readonly uid: number;
      readonly mode: number;
      /** Owner uid of the entry inside this directory that leads towards the target. */
      readonly childUid: number | null;
    }
  | { readonly path: string; readonly error: string };

const STICKY = 0o1000;
const GROUP_OTHER_WRITE = 0o022;

/** Why one ancestor is unsafe, or null. Pure, so the rules are testable on every OS. */
export function unsafeAncestorReason(facts: AncestorFacts, currentUid: number): string | null {
  if ("error" in facts) {
    // Fail closed: if a directory cannot be inspected, its safety cannot be established.
    return `its permissions could not be checked (${facts.error})`;
  }
  const trustedOwner = facts.uid === currentUid || facts.uid === 0;
  if (!trustedOwner) return `it is owned by another user (uid ${facts.uid})`;
  if ((facts.mode & GROUP_OTHER_WRITE) === 0) return null;
  const octal = (facts.mode & 0o7777).toString(8).padStart(4, "0");
  if ((facts.mode & STICKY) === 0) {
    return `other users can write to it (mode ${octal}), so they could replace the directory below it`;
  }
  const childTrusted = facts.childUid === currentUid || facts.childUid === 0;
  return childTrusted
    ? null
    : `it is shared (mode ${octal}) and the entry inside it is owned by another user`;
}

/** Lexical ancestors of an absolute path, nearest first, ending at the root. */
export function ancestorChain(absolutePath: string): string[] {
  const out: string[] = [];
  let current = path.resolve(absolutePath);
  for (;;) {
    const parent = path.dirname(current);
    if (parent === current) return out;
    out.push(parent);
    current = parent;
  }
}

/** Throws INSECURE_PERMISSIONS if any ancestor of `dir` is unsafe (POSIX only). */
export function assertSafeAncestors(dir: string): void {
  if (IS_WINDOWS) return;
  const uid = process.getuid?.();
  if (uid === undefined) return;
  for (const facts of collectAncestorFacts(dir)) {
    const reason = unsafeAncestorReason(facts, uid);
    if (reason) {
      const ownedByUs = !("error" in facts) && facts.uid === uid;
      throw new AmosError(
        "INSECURE_PERMISSIONS",
        `${dir} is not safe because of a directory above it: ${facts.path} — ${reason}.`,
        {
          hint: ownedByUs
            ? `AMOS does not change directories it did not create. Fix it yourself if it is meant to be private (e.g. chmod go-w "${facts.path}"), or choose a data location whose parents only you or root can modify (the default is ~/.local/share/amos).`
            : "AMOS does not change directories it did not create. Choose a data location whose parents only you or root can modify (the default is ~/.local/share/amos).",
          details: { ancestor: facts.path },
        },
      );
    }
  }
}

function collectAncestorFacts(dir: string): AncestorFacts[] {
  const target = path.resolve(dir);
  // Real path of the deepest part of `target` that already exists (the rest will be created by us).
  let existing = target;
  while (!fs.existsSync(existing)) {
    const parent = path.dirname(existing);
    if (parent === existing) break;
    existing = parent;
  }
  const chains: string[][] = [[target, ...ancestorChain(target)]];
  try {
    const real = fs.realpathSync(existing);
    chains.push([real, ...ancestorChain(real)]);
  } catch (error) {
    return [{ path: existing, error: (error as NodeJS.ErrnoException).code ?? "realpath failed" }];
  }

  const seen = new Set<string>();
  const facts: AncestorFacts[] = [];
  for (const chain of chains) {
    // chain[0] is the target (or its real path); chain[i] is the parent of chain[i-1].
    for (let i = 1; i < chain.length; i++) {
      const ancestor = chain[i] as string;
      const child = chain[i - 1] as string;
      if (seen.has(ancestor)) continue;
      seen.add(ancestor);
      let stat: fs.Stats;
      try {
        stat = fs.statSync(ancestor);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT") continue; // not created yet; mkdir will create it 0700
        facts.push({ path: ancestor, error: code ?? "stat failed" });
        continue;
      }
      let childUid: number | null = null;
      try {
        childUid = fs.lstatSync(child).uid;
      } catch {
        childUid = null; // child not created yet: it will be ours
      }
      facts.push({
        path: ancestor,
        uid: stat.uid,
        mode: stat.mode,
        childUid: childUid ?? process.getuid?.() ?? null,
      });
    }
  }
  return facts;
}

/**
 * Create `file` as 0600 if it does not exist (atomically, via open(O_CREAT) with that mode — the
 * umask can only remove bits), or verify and tighten an existing one. Symbolic links are refused:
 * a link could redirect AMOS's writes outside its private directory.
 */
export function ensurePrivateFile(file: string): FileReport {
  const existed = lstatOrNull(file) !== null;
  if (!existed) {
    const fd = fs.openSync(file, "a", 0o600);
    fs.closeSync(fd);
  }
  if (IS_WINDOWS) return { path: file, created: !existed, tightened: false };
  return { ...securePosixFile(file), created: !existed };
}

/**
 * For files SQLite (or anything else) may have created next to ours: verify/tighten each that
 * exists, ignore the rest. Never creates files.
 */
export function securePrivateFilesIfPresent(files: readonly string[]): FileReport[] {
  if (IS_WINDOWS) return [];
  return files
    .filter((f) => lstatOrNull(f) !== null)
    .map((f) => ({ ...securePosixFile(f), created: false }));
}

function securePosixFile(file: string): Omit<FileReport, "created"> {
  const stat = fs.lstatSync(file);
  if (stat.isSymbolicLink()) {
    throw new AmosError("INSECURE_PERMISSIONS", `${file} is a symbolic link; refusing to use it.`, {
      hint: "Replace the link with the real file, or point AMOS at the real location.",
    });
  }
  if (!stat.isFile()) {
    throw new AmosError("INSECURE_PERMISSIONS", `${file} is not a regular file.`);
  }
  assertOwned(stat, file);
  if ((stat.mode & GROUP_OTHER) === 0) return { path: file, tightened: false };
  fs.chmodSync(file, 0o600);
  const after = fs.lstatSync(file).mode;
  if ((after & GROUP_OTHER) !== 0) {
    throw new AmosError("INSECURE_PERMISSIONS", `Could not make ${file} private.`, {
      hint: "The filesystem may not support Unix permissions (e.g. FAT/NTFS mounts). Use an ext4 location.",
    });
  }
  return { path: file, tightened: true };
}

function assertOwned(stat: fs.Stats, target: string): void {
  const uid = process.getuid?.();
  if (uid !== undefined && stat.uid !== uid) {
    throw new AmosError("INSECURE_PERMISSIONS", `${target} is owned by another user.`, {
      hint: "AMOS only stores data in locations owned by the user running it.",
      details: { ownerUid: stat.uid, currentUid: uid },
    });
  }
}

function lstatOrNull(file: string): fs.Stats | null {
  try {
    return fs.lstatSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}
