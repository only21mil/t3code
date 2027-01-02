// oxlint-disable effecttsgo/node-builtin-import -- isolated CLI worker; no server runtime is loaded here.
import type * as NodeFS from "node:fs";
import * as NodePath from "node:path";

// Electron's `node:fs` never unlinks `.asar` files; `original-fs` is its unpatched fs.
const unpatchedFs = () =>
  (process.getBuiltinModule("original-fs") as typeof NodeFS | undefined) ??
  process.getBuiltinModule("node:fs");

// A bind mount has the folder's own device number, and deleting would empty the folder it shows.
function refuseMountPoints(fs: typeof NodeFS, targetPath: string) {
  const mounts = "/proc/self/mountinfo";
  if (!fs.existsSync(mounts)) {
    // Only Linux lists its mounts. Elsewhere the device number shows a mounted volume.
    if (fs.lstatSync(targetPath).dev !== fs.lstatSync(NodePath.dirname(targetPath)).dev)
      throw new Error(`'${targetPath}' is on another filesystem`);
    return;
  }
  const real = fs.realpathSync(targetPath);
  const root = `${real}/`;
  for (const line of fs.readFileSync(mounts, "utf8").split("\n")) {
    const mountPoint = line
      .split(" ")[4]
      ?.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)));
    if (mountPoint === real || mountPoint?.startsWith(root))
      throw new Error(`'${mountPoint}' is a mount point`);
  }
}

const epermUnlink = (path: string) =>
  Object.assign(new Error(`EPERM: operation not permitted, unlink '${path}'`), {
    code: "EPERM",
  });

// Avoid chmodSync: on CoW filesystems like Btrfs, setting the same mode still updates ctime and
// forces a metadata write per inode. Check filesystem boundary and sticky-dir ownership from stat;
// immutable and append-only flags are checked read-only per tree via refuseImmutableFlags.
function refuseProtected(
  _fs: typeof NodeFS,
  path: string,
  dev: number,
  stat: NodeFS.Stats,
  stickyForeignOwner?: number,
) {
  if (stat.dev !== dev) throw new Error(`'${path}' is on another filesystem`);
  if (stickyForeignOwner !== undefined && stat.uid !== stickyForeignOwner) {
    throw epermUnlink(path);
  }
}

const stickyForeignEuid = (folder: NodeFS.Stats): number | undefined => {
  const euid = process.geteuid?.();
  return euid !== undefined && euid !== 0 && (folder.mode & 0o1000) !== 0 && folder.uid !== euid
    ? euid
    : undefined;
};

const isForeignOwned = (stat: NodeFS.Stats): boolean => {
  const euid = process.geteuid?.();
  return euid !== undefined && euid !== 0 && stat.uid !== euid;
};

const MAX_BUFFER_BYTES = 256 * 1024 * 1024;
const FLAG_CHECK_CHUNK = 100;
const LIVE_WRITER_SETTLE_STEPS = 4;
const LIVE_WRITER_POLL_MS = 25;

type ImmutableFlagResult = "ok" | "fallback-chmod" | "fallback-move-tree";

const stripLsattrPrefix = (line: string, prefixes: ReadonlyArray<string>): string | undefined => {
  for (const prefix of prefixes) {
    if (line.startsWith(prefix)) return line.slice(prefix.length);
  }
  return undefined;
};

const ebusyError = (worktreePath: string) =>
  Object.assign(new Error(`EBUSY: resource busy or locked, rmdir '${worktreePath}'`), {
    code: "EBUSY",
  });

/**
 * Checks for immutable and append-only flags without writing inode metadata.
 * Returns `"fallback-chmod"` when no read-only flag scanner is available or its output is
 * ambiguous, and `"fallback-move-tree"` when a foreign-owned entry cannot be verified without
 * chmod (which always fails with EPERM for non-owners).
 */
function refuseImmutableFlags(
  fs: typeof NodeFS,
  targets: ReadonlyArray<string>,
  knownLinks: ReadonlySet<string>,
  directoryFlagsOnly: ReadonlyArray<string> = [],
  allowMoveTreeFallback = false,
  onChmod?: (target: string) => void,
): ImmutableFlagResult {
  if (targets.length === 0 && directoryFlagsOnly.length === 0) return "ok";
  const childProcess = process.getBuiltinModule("node:child_process");
  const env = { ...process.env, LC_ALL: "C" };
  const osType = process.getBuiltinModule("node:os").type();
  if (osType === "Linux") {
    const runLsattr = (args: ReadonlyArray<string>): ImmutableFlagResult => {
      const result = childProcess.spawnSync("lsattr", args, {
        encoding: "utf8",
        maxBuffer: MAX_BUFFER_BYTES,
        env,
      });
      if (result.error || result.status !== 0) return "fallback-chmod";
      const expectAbsolute = NodePath.isAbsolute(targets[0] ?? directoryFlagsOnly[0] ?? "");
      // Parse the flag prefix independently of the filename so embedded CRs are preserved.
      for (const line of result.stdout.split("\n")) {
        if (line === "") continue;
        const space = line.indexOf(" ");
        if (space >= 8 && /^[a-zA-Z-]+$/.test(line.slice(0, space))) {
          const flags = line.slice(0, space);
          const entryPath = line.slice(space + 1);
          if (entryPath === "" || (expectAbsolute && !NodePath.isAbsolute(entryPath))) {
            return "fallback-chmod";
          }
          if (entryPath.endsWith("/..")) continue;
          if (flags.includes("i") || flags.includes("a")) throw epermUnlink(entryPath);
          continue;
        }
        // `lsattr -R` prints `<dir>:` headers; treat any other line as ambiguous and fall back.
        if (
          line.endsWith(":") &&
          fs.lstatSync(line.slice(0, -1), { throwIfNoEntry: false })?.isDirectory()
        ) {
          continue;
        }
        return "fallback-chmod";
      }
      for (const line of result.stderr.split("\n")) {
        if (line === "") continue;
        const deniedPath = stripLsattrPrefix(line, [
          "lsattr: Permission denied While reading flags on ",
          "lsattr: Permission denied While opening ",
        ]);
        if (deniedPath !== undefined) {
          const stat = fs.lstatSync(deniedPath, { throwIfNoEntry: false });
          if (stat && !stat.isSymbolicLink()) {
            if (allowMoveTreeFallback && isForeignOwned(stat)) return "fallback-move-tree";
            fs.chmodSync(deniedPath, stat.mode);
            onChmod?.(deniedPath);
          }
          continue;
        }
        const unsupportedPath = stripLsattrPrefix(line, [
          "lsattr: Operation not supported While reading flags on ",
          "lsattr: Inappropriate ioctl for device While reading flags on ",
          "lsattr: Operation not supported While opening ",
          "lsattr: Inappropriate ioctl for device While opening ",
        ]);
        if (unsupportedPath !== undefined) {
          if (knownLinks.has(unsupportedPath)) continue;
          const stat = fs.lstatSync(unsupportedPath, { throwIfNoEntry: false });
          if (stat && (stat.isFile() || stat.isDirectory())) {
            if (allowMoveTreeFallback && isForeignOwned(stat)) return "fallback-move-tree";
            fs.chmodSync(unsupportedPath, stat.mode);
            onChmod?.(unsupportedPath);
          }
          continue;
        }
        return "fallback-chmod";
      }
      return "ok";
    };
    if (directoryFlagsOnly.length > 0) {
      const check = runLsattr(["-d", "--", ...directoryFlagsOnly]);
      if (check !== "ok") return check;
    }
    for (let index = 0; index < targets.length; index += FLAG_CHECK_CHUNK) {
      const chunk = targets.slice(index, index + FLAG_CHECK_CHUNK);
      const check = runLsattr(["-R", "-a", "--", ...chunk]);
      if (check !== "ok") return check;
    }
    return "ok";
  }
  if (osType === "Darwin") {
    const runFind = (args: ReadonlyArray<string>) => {
      const result = childProcess.spawnSync("find", args, {
        encoding: "utf8",
        maxBuffer: 16 * 1024 * 1024,
        env,
      });
      if (result.error || result.status !== 0) return false;
      const found = result.stdout.replace(/\r?\n$/, "");
      if (found !== "") throw epermUnlink(found);
      return true;
    };
    const flagExpr = [
      "(",
      "-flags",
      "+uchg",
      "-o",
      "-flags",
      "+uappnd",
      "-o",
      "-flags",
      "+schg",
      "-o",
      "-flags",
      "+sappnd",
      ")",
      "-print",
      "-quit",
    ];
    if (
      directoryFlagsOnly.length > 0 &&
      !runFind(["--", ...directoryFlagsOnly, "-maxdepth", "0", ...flagExpr])
    ) {
      return "fallback-chmod";
    }
    for (let index = 0; index < targets.length; index += FLAG_CHECK_CHUNK) {
      const chunk = targets.slice(index, index + FLAG_CHECK_CHUNK);
      if (!runFind(["--", ...chunk, ...flagExpr])) return "fallback-chmod";
    }
    return "ok";
  }
  return "fallback-chmod";
}

function chmodFallback(
  fs: typeof NodeFS,
  target: string,
  stopOnForeign = false,
  parentDev?: number,
  onChmod?: (target: string) => void,
): boolean {
  const stat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (!stat || stat.isSymbolicLink()) return true;
  if (stopOnForeign && isForeignOwned(stat)) return false;
  // Empty subvolumes (such as read-only Btrfs snapshots) reject chmod with EROFS; fall back to
  // moveTree on root moves so they are removed with rmdir without chmod, as before.
  if (
    stat.isDirectory() &&
    parentDev !== undefined &&
    isSubvolumeOrMount(fs, stat, parentDev) &&
    !holdsFiles(fs, target)
  ) {
    return !stopOnForeign;
  }
  fs.chmodSync(target, stat.mode);
  onChmod?.(target);
  if (stat.isDirectory()) {
    const dev =
      parentDev !== undefined && isSubvolumeOrMount(fs, stat, parentDev)
        ? stat.dev
        : (parentDev ?? stat.dev);
    for (const name of fs.readdirSync(target)) {
      if (!chmodFallback(fs, NodePath.join(target, name), stopOnForeign, dev, onChmod)) {
        return false;
      }
    }
  }
  return true;
}

type UnlinkedLink = {
  readonly rel: string;
  readonly target: string | Buffer;
  readonly type?: "junction" | "file";
};

const isWindowsOs = () => process.getBuiltinModule("node:os").type() === "Windows_NT";

const isRootRenameFallbackError = (code: string | undefined) =>
  code === "EXDEV" ||
  (isWindowsOs() && (code === "EPERM" || code === "EACCES" || code === "EBUSY"));

function unlinkSymlinkIfPresent(
  fs: typeof NodeFS,
  link: string,
): Omit<UnlinkedLink, "rel"> | undefined {
  try {
    if (!fs.lstatSync(link).isSymbolicLink()) return undefined;
    const isWindows = isWindowsOs();
    // Preserve raw target bytes on POSIX so non-UTF-8 symlink targets roll back intact.
    const target = isWindows
      ? fs.readlinkSync(link)
      : fs.readlinkSync(link, { encoding: "buffer" });
    let type: "junction" | "file" | undefined;
    if (isWindows) {
      try {
        type = fs.statSync(link).isDirectory() ? "junction" : "file";
      } catch {
        type = undefined;
      }
    }
    fs.unlinkSync(link);
    return type === undefined ? { target } : { target, type };
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "EISDIR" && code !== "EINVAL") throw cause;
    return undefined;
  }
}

// Match mkdtempSync's 6-character suffix so basenames up to 239 bytes fit within ext4's 255-byte limit.
function pickAsidePath(fs: typeof NodeFS, prefix: string): string {
  const crypto = process.getBuiltinModule("node:crypto");
  for (let attempt = 0; attempt < 32; attempt++) {
    const candidate = `${prefix}${crypto.randomBytes(3).toString("hex")}`;
    if (fs.lstatSync(candidate, { throwIfNoEntry: false }) === undefined) return candidate;
  }
  return `${prefix}${crypto.randomUUID()}`;
}

function isInsidePath(target: string, root: string): boolean {
  return target === root || target.startsWith(`${root}/`);
}

const hasGitEntry = (fs: typeof NodeFS, worktreePath: string): boolean =>
  fs.lstatSync(NodePath.join(worktreePath, ".git"), { throwIfNoEntry: false }) !== undefined;

const isSameAdminDir = (
  fs: typeof NodeFS,
  worktreePath: string,
  expectedAdminDir: string,
): boolean => {
  const gitPath = NodePath.join(worktreePath, ".git");
  try {
    const stat = fs.lstatSync(gitPath, { throwIfNoEntry: false });
    if (stat === undefined) return true;
    let target: string | undefined;
    if (stat.isFile()) {
      const contents = fs.readFileSync(gitPath, "utf8");
      if (contents.startsWith("gitdir: ")) {
        const raw = contents.slice("gitdir: ".length).replace(/[\r\n]+$/u, "");
        if (raw !== "") target = raw;
      }
    } else if (stat.isSymbolicLink()) {
      target = fs.readlinkSync(gitPath);
    }
    if (target === undefined) return false;
    const resolved = fs.realpathSync(NodePath.resolve(worktreePath, target));
    const expected = fs.realpathSync(expectedAdminDir);
    return isWindowsOs()
      ? resolved.toLowerCase() === expected.toLowerCase()
      : resolved === expected;
  } catch {
    return false;
  }
};

function isWritableFd(fs: typeof NodeFS, pid: number, fd: string): boolean {
  try {
    const info = fs.readFileSync(`/proc/${pid}/fdinfo/${fd}`, "utf8");
    const match = /^flags:\s+([0-7]+)/m.exec(info);
    return match !== null && (parseInt(match[1]!, 8) & 3) !== 0;
  } catch {
    return false;
  }
}

function isDirFd(fs: typeof NodeFS, pid: number, fd: string): boolean {
  try {
    return fs.statSync(`/proc/${pid}/fd/${fd}`).isDirectory();
  } catch {
    return false;
  }
}

/**
 * On Linux, checks `/proc` for another process holding an open writable descriptor, directory
 * descriptor, or cwd inside any of `roots`, excluding `ignoredPids` (the worker and its server
 * caller).
 */
function findLiveWriters(
  fs: typeof NodeFS,
  roots: ReadonlyArray<string>,
  ignoredPids: ReadonlySet<number>,
): {
  readonly available: boolean;
  readonly active: boolean;
  readonly hasCwdOrDirFd: boolean;
  readonly writableRels: ReadonlyArray<string>;
} {
  if (!fs.existsSync("/proc/self/mountinfo")) {
    return { available: false, active: false, hasCwdOrDirFd: false, writableRels: [] };
  }
  const resolved = roots.flatMap((root) => {
    const trimmed = root.length > 1 && root.endsWith("/") ? root.slice(0, -1) : root;
    try {
      const real = fs.realpathSync(trimmed);
      return real === trimmed ? [trimmed] : [trimmed, real];
    } catch {
      return [trimmed];
    }
  });
  let entries: string[];
  try {
    entries = fs.readdirSync("/proc");
  } catch {
    return { available: false, active: false, hasCwdOrDirFd: false, writableRels: [] };
  }
  let active = false;
  let hasCwdOrDirFd = false;
  const writableRels = new Set<string>();
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    if (ignoredPids.has(pid)) continue;
    try {
      const cwd = fs.readlinkSync(`/proc/${pid}/cwd`);
      if (resolved.some((root) => isInsidePath(cwd, root))) {
        active = true;
        hasCwdOrDirFd = true;
      }
    } catch {
      // Process exited or belongs to another user.
    }
    let fds: string[];
    try {
      fds = fs.readdirSync(`/proc/${pid}/fd`);
    } catch {
      continue;
    }
    for (const fd of fds) {
      try {
        const target = fs.readlinkSync(`/proc/${pid}/fd/${fd}`);
        const matchRoot = resolved.find((root) => isInsidePath(target, root));
        if (matchRoot !== undefined) {
          if (isWritableFd(fs, pid, fd)) {
            active = true;
            if (target.length > matchRoot.length) {
              const prefix = matchRoot.endsWith("/") ? matchRoot : `${matchRoot}/`;
              writableRels.add(target.slice(prefix.length));
            }
          } else if (isDirFd(fs, pid, fd)) {
            active = true;
            hasCwdOrDirFd = true;
          }
        }
      } catch {
        // Descriptor closed or unreadable.
      }
    }
  }
  return { available: true, active, hasCwdOrDirFd, writableRels: [...writableRels] };
}

// Every Btrfs subvolume, such as a snapshot, has its own device number without being a mount.
// `refuseMountPoints` tells the two apart, but only on Linux.
const isSubvolumeOrMount = (fs: typeof NodeFS, folder: NodeFS.Stats, parentDev: number) =>
  folder.dev !== parentDev && fs.existsSync("/proc/self/mountinfo");

const holdsFiles = (fs: typeof NodeFS, folder: string): boolean =>
  fs
    .readdirSync(folder, { withFileTypes: true })
    .some((entry) => !entry.isDirectory() || holdsFiles(fs, NodePath.join(folder, entry.name)));

/**
 * Electron 44's rmSync on Windows stops at a read-only file, such as a Git object, and at a hard
 * link to a library another program has loaded, such as one from uv's cache. unlinkSync deletes
 * both. Read-only files are not made writable: that would reach their other hard links.
 */
function deleteTree(target: string) {
  const fs = unpatchedFs();
  const remove = () => fs.rmSync(target, { recursive: true, force: true, maxRetries: 3 });
  const unlinkFiles = (path: string) => {
    try {
      const stat = fs.lstatSync(path);
      if (stat.isDirectory()) {
        if (!(stat.mode & 0o200)) fs.chmodSync(path, stat.mode | 0o200);
        for (const name of fs.readdirSync(path)) unlinkFiles(NodePath.join(path, name));
      } else fs.unlinkSync(path);
    } catch (cause) {
      // Another program deleted it first.
      if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause;
    }
  };
  try {
    remove();
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== "EPERM") throw cause;
    unlinkFiles(target);
    remove();
  }
  if (fs.existsSync(target)) throw new Error(`'${target}' is still there after deleting it`);
}

/** Reftable keeps HEAD in tables instead of its file. Git locks either as `<file>.lock`. */
export const HEAD_FILES = ["HEAD", "reftable/tables.list"] as const;

/** Differs once a worktree's HEAD has moved. */
export function readHeadState(adminDir: string) {
  const fs = unpatchedFs();
  return HEAD_FILES.map((name) => NodePath.join(adminDir, name))
    .map((file) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim() : ""))
    .join(" ");
}

export function lowerRemovalWorkerPriority() {
  const os = process.getBuiltinModule("node:os");
  try {
    os.setPriority(os.constants.priority.PRIORITY_LOW);
  } catch {
    // Priority adjustment is best-effort across platforms and sandboxes.
  }
  // Only Linux exposes /proc/self/mountinfo and supports ionice idle scheduling class.
  if (unpatchedFs().existsSync("/proc/self/mountinfo")) {
    try {
      process
        .getBuiltinModule("node:child_process")
        .spawnSync("ionice", ["-c", "3", "-p", String(process.pid)], { stdio: "ignore" });
    } catch {
      // ionice may be absent or disallowed in restricted environments.
    }
  }
}

/**
 * Removes a worktree's folder, or puts it back. Everything first moves into a folder beside it,
 * which `mark` names so `undoStoppedRemoval` can finish for a killed worker. If a move fails, it
 * all moves back, except over anything new: that stays, and the older copy is left aside.
 */
export function removeWorktreeContents(
  worktreePath: string,
  mark: string,
  serverPid: number,
  headState?: string,
  force = false,
) {
  const fs = unpatchedFs();
  // A crashed server does not take this process with it, and its successor may already be undoing
  // the move. Leave the rest to that.
  const stopWithServer = () => {
    try {
      process.kill(serverPid, 0);
    } catch {
      process.exit(1);
    }
  };
  // A commit made on a detached HEAD since it was saved would go with the worktree. Git's own lock
  // keeps one from landing after the check, and goes with the worktree's metadata.
  let headLock: string | undefined;
  const lockHead = () => {
    if (headState === undefined) return;
    const adminDir = NodePath.dirname(mark);
    const [head, tables] = HEAD_FILES;
    const reftable = fs.existsSync(NodePath.join(adminDir, tables));
    const file = NodePath.join(adminDir, reftable ? tables : head);
    const lock = `${file}.lock`;
    try {
      try {
        // As a link, `undoStoppedRemoval` can tell it from a lock Git holds.
        fs.linkSync(file, lock);
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code === "EEXIST") throw cause;
        // Not every filesystem has hard links.
        fs.closeSync(fs.openSync(lock, "wx"));
      }
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== "EEXIST") throw cause;
      throw new Error(`'${worktreePath}' is in use by a Git command`, { cause });
    }
    headLock = lock;
    if (readHeadState(adminDir) !== headState)
      throw new Error(`'${worktreePath}' is on another commit or branch now`);
  };
  // Links move as links, so nothing outside the tree is followed. `from` goes only once empty.
  const movedLinks: string[] = [];
  let movingBack = false;
  let movedGit = false;
  let leftAside = 0;
  const moveTree = (from: string, to: string, stat = fs.lstatSync(from)) => {
    const { mode, dev, mtimeMs } = stat;
    if (!movingBack && !force && dirMtimes.size > 0) {
      const expectedMtime = dirMtimes.get(NodePath.relative(worktreePath, from));
      if (expectedMtime !== undefined && mtimeMs !== expectedMtime) {
        throw ebusyError(worktreePath);
      }
    }
    // Moving back, a directory that was never removed is already there and keeps its mode.
    const created = fs.mkdirSync(to, { recursive: true }) !== undefined;
    const leftAsideBefore = leftAside;
    const entries = fs.readdirSync(from, { withFileTypes: true });
    // `.git` moves last, so a worktree whose move was killed is still one.
    entries.sort((a, b) => Number(a.name === ".git") - Number(b.name === ".git"));
    for (const entry of entries) {
      stopWithServer();
      const source = NodePath.join(from, entry.name);
      const target = NodePath.join(to, entry.name);
      const existing = movingBack ? fs.lstatSync(target, { throwIfNoEntry: false }) : undefined;
      const folder = entry.isDirectory() ? fs.lstatSync(source) : undefined;
      // Files cannot be renamed out of a subvolume, but the subvolume itself can be renamed. One
      // without files needs neither, and an empty read-only snapshot would fail `moveWhole`.
      const whole =
        folder !== undefined && isSubvolumeOrMount(fs, folder, dev) && holdsFiles(fs, source);
      // Only a real directory is entered: a link in its place can lead outside the worktree.
      if (existing && (whole || !(folder && existing.isDirectory()))) leftAside++;
      else if (whole && !movingBack) moveWhole(source, target);
      else if (folder && !whole) moveTree(source, target, folder);
      else {
        fs.renameSync(source, target);
        if (!movingBack && from === worktreePath && entry.name === ".git") movedGit = true;
        if (entry.isSymbolicLink()) movedLinks.push(target);
      }
    }
    if (created) fs.chmodSync(to, mode);
    // `.git` is gone, so no new Git command can start here. The folder itself is still there, so
    // what moves back finds it with the mode it had.
    if (from === worktreePath) lockHead();
    if (leftAside === leftAsideBefore) fs.rmdirSync(from);
  };
  // Deleting what moved as one piece must not stop partway, so whatever would have refused to
  // move refuses here.
  let wholeFallbackMoveTree = false;
  const fallbackMoveTreeSentinel = Symbol("fallback-move-tree");
  const ignoredPids = new Set([process.pid, serverPid]);
  const dirMtimes = new Map<string, number>();
  const hasDirMtimeChanged = (baseDir: string) => {
    for (const [rel, mtimeMs] of dirMtimes) {
      if (
        fs.lstatSync(NodePath.join(baseDir, rel), { throwIfNoEntry: false })?.mtimeMs !== mtimeMs
      ) {
        return true;
      }
    }
    return false;
  };
  const hasProc = fs.existsSync("/proc/self/mountinfo");
  const fileStats =
    !force && hasProc
      ? new Map<
          string,
          readonly [dev: number, ino: number, mtimeMs: number, ctimeMs: number, size: number]
        >()
      : undefined;
  const chmodCtimes = new Map<string, number>();
  const seenWritableRels = new Set<string>();
  const knownIgnoredRels = new Set<string>();
  const recordWritableRels = (rels: ReadonlyArray<string>) => {
    if (fileStats === undefined) return;
    for (const rel of rels) {
      if (fileStats.has(rel)) seenWritableRels.add(rel);
    }
  };
  const refreshCtimeAfterChmod = (target: string) => {
    if (fileStats === undefined) return;
    const rel = NodePath.relative(worktreePath, target);
    const baseline = fileStats.get(rel);
    if (baseline === undefined) return;
    const updated = fs.lstatSync(target, { throwIfNoEntry: false });
    if (updated === undefined || updated.dev !== baseline[0] || updated.ino !== baseline[1]) {
      return;
    }
    chmodCtimes.set(`${baseline[0]}:${baseline[1]}`, updated.ctimeMs);
  };
  const filterNonIgnored = (baseDir: string, rels: ReadonlyArray<string>): string[] => {
    const unknown = rels.filter((rel) => !knownIgnoredRels.has(rel));
    if (unknown.length === 0) return [];
    const result = process
      .getBuiltinModule("node:child_process")
      .spawnSync("git", ["check-ignore", "-z", "--stdin"], {
        cwd: baseDir,
        input: `${unknown.join("\0")}\0`,
        encoding: "utf8",
        maxBuffer: MAX_BUFFER_BYTES,
        env: {
          ...process.env,
          LC_ALL: "C",
          GIT_DIR: NodePath.join(baseDir, ".git"),
          GIT_WORK_TREE: baseDir,
        },
      });
    // Exit 1 means none ignored, 128 or spawn error means not a real repo: refuse conservatively.
    if (result.error || result.status !== 0) return unknown;
    const ignored = new Set(result.stdout.split("\0").filter((entry) => entry !== ""));
    for (const rel of ignored) knownIgnoredRels.add(rel);
    return unknown.filter((rel) => !ignored.has(rel));
  };
  const hasNonIgnoredFileChanged = (baseDir: string, rels: Iterable<string>, skipCtime = false) => {
    if (fileStats === undefined) return false;
    const changed: string[] = [];
    for (const rel of rels) {
      if (knownIgnoredRels.has(rel)) continue;
      const baseline = fileStats.get(rel);
      if (baseline === undefined) continue;
      const current = fs.lstatSync(NodePath.join(baseDir, rel), { throwIfNoEntry: false });
      const [dev, ino, mtimeMs, ctimeMs, size] = baseline;
      const expectedCtimeMs = chmodCtimes.get(`${dev}:${ino}`) ?? ctimeMs;
      if (
        current === undefined ||
        current.dev !== dev ||
        current.ino !== ino ||
        current.mtimeMs !== mtimeMs ||
        (!skipCtime && current.ctimeMs !== expectedCtimeMs) ||
        current.size !== size
      ) {
        changed.push(rel);
      }
    }
    return changed.length > 0 && filterNonIgnored(baseDir, changed).length > 0;
  };
  const moveWhole = (from: string, to: string, beforeLock?: () => void, enospcFallback = false) => {
    const isRootMove = from === worktreePath;
    refuseMountPoints(fs, from);
    const links: string[] = [];
    const knownLinks = new Set<string>();
    const inspect = (directory: string, parentDev?: number, parentStickyOwner?: number) => {
      const folder = fs.lstatSync(directory);
      const dev =
        parentDev === undefined || isSubvolumeOrMount(fs, folder, parentDev)
          ? folder.dev
          : parentDev;
      refuseProtected(fs, directory, dev, folder, parentStickyOwner);
      if (isRootMove && !force) dirMtimes.set(NodePath.relative(from, directory), folder.mtimeMs);
      const entries = fs.readdirSync(directory, { withFileTypes: true });
      if (entries.length > 0) fs.accessSync(directory, fs.constants.W_OK | fs.constants.X_OK);
      const stickyOwner = stickyForeignEuid(folder);
      for (const entry of entries) {
        const source = NodePath.join(directory, entry.name);
        if (entry.isDirectory()) inspect(source, dev, stickyOwner);
        else if (entry.isSymbolicLink()) {
          if (stickyOwner !== undefined) {
            const stat = fs.lstatSync(source, { throwIfNoEntry: false });
            if (stat === undefined) continue;
            refuseProtected(fs, source, dev, stat, stickyOwner);
          }
          links.push(NodePath.join(to, NodePath.relative(from, source)));
          knownLinks.add(source);
        } else {
          const stat = fs.lstatSync(source);
          refuseProtected(fs, source, dev, stat, stickyOwner);
          if (isRootMove && fileStats !== undefined && stat.isFile()) {
            fileStats.set(NodePath.relative(from, source), [
              stat.dev,
              stat.ino,
              stat.mtimeMs,
              stat.ctimeMs,
              stat.size,
            ]);
          }
        }
      }
    };
    inspect(from);
    const onChmod = isRootMove ? refreshCtimeAfterChmod : undefined;
    const flagCheck = refuseImmutableFlags(
      fs,
      [from],
      knownLinks,
      [],
      isRootMove && !enospcFallback,
      onChmod,
    );
    if (flagCheck === "fallback-move-tree") {
      wholeFallbackMoveTree = true;
      throw fallbackMoveTreeSentinel;
    }
    if (
      flagCheck === "fallback-chmod" &&
      !chmodFallback(fs, from, isRootMove && !enospcFallback, undefined, onChmod)
    ) {
      wholeFallbackMoveTree = true;
      throw fallbackMoveTreeSentinel;
    }
    // Check `/proc` before writing the mark, locking HEAD, or renaming so killing the worker
    // during the scan leaves the checkout and `.git` untouched.
    if (isRootMove && !force) {
      let live = findLiveWriters(fs, [worktreePath], ignoredPids);
      // Without /proc, non-Windows OSes (e.g. macOS) cannot detect processes holding cwd or a
      // directory descriptor inside the worktree; fall back to moveTree so rmdir refuses new
      // entries and later relative writes fail visibly with ENOENT instead of being deleted.
      if (!live.available && !isWindowsOs() && !enospcFallback) {
        wholeFallbackMoveTree = true;
        throw fallbackMoveTreeSentinel;
      }
      if (live.active) {
        // An idle shell, editor, stopping terminal, or process with an open log or database may
        // hold cwd or a writable descriptor without writing. Settle briefly and refuse only if a
        // directory mtime moves, a non-ignored file changes in place, or the path is recreated.
        recordWritableRels(live.writableRels);
        const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
        for (let attempt = 0; attempt < LIVE_WRITER_SETTLE_STEPS; attempt++) {
          stopWithServer();
          if (
            hasNonIgnoredFileChanged(worktreePath, seenWritableRels) ||
            hasDirMtimeChanged(worktreePath)
          ) {
            throw ebusyError(worktreePath);
          }
          Atomics.wait(sleepBuf, 0, 0, LIVE_WRITER_POLL_MS);
          live = findLiveWriters(fs, [worktreePath], ignoredPids);
          recordWritableRels(live.writableRels);
          if (!live.available || !live.active) break;
        }
        // Scan all recorded files before directory mtimes so a file added during the scan is seen.
        if (
          (fileStats !== undefined && hasNonIgnoredFileChanged(worktreePath, fileStats.keys())) ||
          hasDirMtimeChanged(worktreePath)
        ) {
          throw ebusyError(worktreePath);
        }
      }
      // A process holding cwd or a directory fd stays on the renamed inode, so fall back to
      // moveTree where rmdir refuses new entries and later writes fail visibly with ENOENT.
      if (!enospcFallback && ((!live.available && !isWindowsOs()) || live.hasCwdOrDirFd)) {
        wholeFallbackMoveTree = true;
        throw fallbackMoveTreeSentinel;
      }
    }
    stopWithServer();
    // Last, as inspecting a large worktree takes time.
    if (isRootMove) {
      beforeLock?.();
      lockHead();
    }
    try {
      fs.renameSync(from, to);
    } catch (cause) {
      if (
        isRootMove &&
        !enospcFallback &&
        isRootRenameFallbackError((cause as NodeJS.ErrnoException).code)
      ) {
        wholeFallbackMoveTree = true;
      }
      throw cause;
    }
    for (const link of links) movedLinks.push(link);
  };
  // Beside the worktree, so the rename stays on its filesystem.
  const prefix = `${worktreePath}.removing-`;
  const asides: string[] = [];
  const unlinkedLinks: Array<UnlinkedLink & { readonly ownerAside: string }> = [];
  let markWritten = false;
  let movedWhole = false;
  const tryWriteMark = (asidePath: string) => {
    // Record the aside before locking HEAD or renaming so undoStoppedRemoval can release
    // the worker's lock if killed before the rename completes. Skip only when full.
    try {
      fs.writeFileSync(mark, asidePath, { flush: true });
      markWritten = true;
    } catch (markCause) {
      if ((markCause as NodeJS.ErrnoException).code !== "ENOSPC") throw markCause;
    }
  };
  try {
    // Rename the worktree in one atomic syscall to avoid O(N) mkdir/rename/chmod/rmdir writes on
    // CoW filesystems like Btrfs, and to avoid needing free blocks when the disk is full.
    const wholeAside = pickAsidePath(fs, prefix);
    try {
      moveWhole(worktreePath, wholeAside, () => tryWriteMark(wholeAside));
      asides.push(wholeAside);
      movedWhole = true;
      // Refuse before deleting anything if a writer recreated the path, changed a non-ignored
      // file, moved a directory mtime, or raced a cwd/dirfd into the aside during the rename.
      const postLive =
        !force && hasProc ? findLiveWriters(fs, [wholeAside], ignoredPids) : undefined;
      if (
        fs.lstatSync(worktreePath, { throwIfNoEntry: false }) !== undefined ||
        (!force &&
          ((fileStats !== undefined && hasNonIgnoredFileChanged(wholeAside, fileStats.keys())) ||
            hasDirMtimeChanged(wholeAside) ||
            (postLive !== undefined && (!postLive.available || postLive.hasCwdOrDirFd))))
      ) {
        throw ebusyError(worktreePath);
      }
    } catch (cause) {
      if (!wholeFallbackMoveTree) throw cause;
      if (headLock !== undefined) {
        fs.rmSync(headLock, { force: true });
        headLock = undefined;
      }
      if (markWritten) {
        fs.rmSync(mark, { force: true });
        markWritten = false;
      }
      wholeFallbackMoveTree = false;
      try {
        const treeAside = fs.mkdtempSync(prefix);
        asides.push(treeAside);
        // Record the aside before moving entries so undoStoppedRemoval can finish if killed.
        fs.writeFileSync(mark, treeAside, { flush: true });
        markWritten = true;
        moveTree(worktreePath, treeAside);
        // Each renameSync in moveTree updates the moved file's ctime, so compare identity, mtime, and size.
        if (
          !force &&
          fileStats !== undefined &&
          hasNonIgnoredFileChanged(treeAside, fileStats.keys(), true)
        ) {
          throw ebusyError(worktreePath);
        }
      } catch (fallbackCause) {
        if ((fallbackCause as NodeJS.ErrnoException).code !== "ENOSPC") throw fallbackCause;
        // Drop an empty staged folder when mkdtemp succeeded but mark or first mkdir hit ENOSPC.
        if (asides.length === 1 && fs.readdirSync(asides[0]!).length === 0) {
          fs.rmdirSync(asides[0]!);
          asides.length = 0;
          if (markWritten) {
            fs.rmSync(mark, { force: true });
            markWritten = false;
          }
        }
        // A full disk has no room for new folders, so rename what is left as one piece.
        const rest = pickAsidePath(fs, prefix);
        dirMtimes.clear();
        fileStats?.clear();
        seenWritableRels.clear();
        chmodCtimes.clear();
        moveWhole(
          worktreePath,
          rest,
          asides.length === 0 ? () => tryWriteMark(rest) : undefined,
          true,
        );
        asides.push(rest);
        movedWhole = true;
        if (
          fs.lstatSync(worktreePath, { throwIfNoEntry: false }) !== undefined ||
          (!force &&
            ((fileStats !== undefined && hasNonIgnoredFileChanged(rest, fileStats.keys())) ||
              hasDirMtimeChanged(rest)))
        ) {
          throw ebusyError(worktreePath);
        }
      }
    }
    // Clear only the mark before the first unlink so a killed worker never leaves recovery
    // restoring a partially stripped checkout. Keep HEAD.lock until Git removes the metadata so
    // a process still inside the tree cannot land a detached commit during deletion.
    stopWithServer();
    if (markWritten) {
      fs.rmSync(mark, { force: true });
      markWritten = false;
    }
    // A link into the worktree, such as a junction Next.js keeps in `.next`, now points nowhere.
    // Electron 44's rmSync on Windows returns without deleting anything from a tree that holds one.
    for (const link of movedLinks) {
      const ownerAside = asides.find((candidate) => isInsidePath(link, candidate)) ?? asides[0]!;
      const removed = unlinkSymlinkIfPresent(fs, link);
      if (removed !== undefined) {
        unlinkedLinks.push({ ownerAside, rel: NodePath.relative(ownerAside, link), ...removed });
      }
    }
  } catch (cause) {
    if (headLock !== undefined) fs.rmSync(headLock, { force: true });
    if (asides.length === 0) {
      if (markWritten) fs.rmSync(mark, { force: true });
      throw cause;
    }
    const wholeAside = movedWhole ? asides.at(-1) : undefined;
    const partialAside = movedWhole ? (asides.length > 1 ? asides[0] : undefined) : asides[0];
    const restoreAside = wholeAside ?? partialAside!;
    movingBack = true;
    try {
      const rootStat = fs.lstatSync(worktreePath, { throwIfNoEntry: false });
      if (wholeAside !== undefined && rootStat === undefined) {
        // Put the whole tree back in one rename when nothing appeared at the original path.
        fs.renameSync(wholeAside, worktreePath);
        if (partialAside !== undefined) moveTree(partialAside, worktreePath);
      } else {
        if (
          rootStat !== undefined &&
          (!rootStat.isDirectory() ||
            (hasGitEntry(fs, worktreePath) &&
              (wholeAside !== undefined ||
                (movedGit && !isSameAdminDir(fs, worktreePath, NodePath.dirname(mark))))))
        ) {
          throw Object.assign(
            new Error(`another repository or worktree exists at '${worktreePath}'`),
            { code: "EEXIST" },
          );
        }
        // First, because the mark is only found through it.
        const gitTarget = NodePath.join(worktreePath, ".git");
        if (!fs.lstatSync(gitTarget, { throwIfNoEntry: false })) {
          const gitSource = asides
            .map((candidate) => NodePath.join(candidate, ".git"))
            .find((candidate) => fs.existsSync(candidate));
          if (gitSource !== undefined) {
            fs.mkdirSync(worktreePath, { recursive: true });
            fs.renameSync(gitSource, gitTarget);
          }
        }
        for (const candidate of asides.toReversed()) moveTree(candidate, worktreePath);
      }
      for (const { ownerAside, rel, target, type } of unlinkedLinks.toReversed()) {
        const restored = NodePath.join(worktreePath, rel);
        const targetPath =
          fs.lstatSync(restored, { throwIfNoEntry: false }) === undefined &&
          fs.lstatSync(NodePath.dirname(restored), { throwIfNoEntry: false })?.isDirectory()
            ? restored
            : NodePath.join(ownerAside, rel);
        if (
          fs.lstatSync(targetPath, { throwIfNoEntry: false }) === undefined &&
          fs.lstatSync(NodePath.dirname(targetPath), { throwIfNoEntry: false })?.isDirectory()
        ) {
          if (type === undefined) fs.symlinkSync(target, targetPath);
          else fs.symlinkSync(target, targetPath, type);
        }
      }
      if (markWritten) fs.rmSync(mark, { force: true });
    } catch (restoreCause) {
      // oxlint-disable-next-line eslint/preserve-caught-error -- the AggregateError below carries both this error and the original
      throw new Error(`could not put back the files moved to '${restoreAside}'`, {
        cause: new AggregateError([cause, restoreCause]),
      });
    }
    if (leftAside > 0) {
      throw new Error(
        `kept what was written to '${worktreePath}' during the removal; the older copies are in '${restoreAside}'`,
        { cause },
      );
    }
    throw cause;
  }
  for (const aside of asides) deleteTree(aside);
}

/**
 * Deletes ignored folders that an install or build fills again, or leaves them all as they were.
 * Entries first move into a folder inside theirs, so a file in use on Windows loses nothing and
 * the next cleanup finds a delete that was cut short. On a full disk, what cannot move is deleted
 * where it is, after stricter checks.
 */
export function removeRebuildableFolders(folders: ReadonlyArray<string>) {
  const fs = unpatchedFs();
  const asides: string[] = [];
  const plans: Array<{
    readonly folder: string;
    /** What the next cleanup recognizes a cut-short delete by, so it goes last. */
    readonly aside: string | undefined;
    /** Set when the disk was full: all the folder's names, and those that did not move. */
    readonly full?: { readonly names: ReadonlyArray<string>; readonly rest: ReadonlyArray<string> };
  }> = [];
  const moved: Array<{ readonly from: string; readonly to: string }> = [];
  const links: string[] = [];
  const knownLinks = new Set<string>();
  // What marks a folder as deletable stays in place until everything else is gone.
  const tags = new Map<string, number>();
  const isTag = (path: string) => {
    const stat = fs.lstatSync(path);
    if (NodePath.basename(path) !== "CACHEDIR.TAG" || !stat.isFile()) return false;
    tags.set(path, stat.mtimeMs);
    return true;
  };
  const move = (from: string, to: string) => {
    fs.renameSync(from, to);
    moved.push({ from, to });
  };
  const refuseRepository = (directory: string, names: ReadonlySet<string>) => {
    if (names.has(".git") || ["head", "objects", "refs"].every((name) => names.has(name)))
      throw new Error(`'${directory}' is a Git repository`);
  };
  // `dev` is set for what is deleted in place: that must not stop partway, so whatever would
  // refuse to be deleted refuses here.
  const inspect = (
    directory: string,
    dev?: number,
    entries = fs.readdirSync(directory, { withFileTypes: true }),
    parentStickyOwner?: number,
  ) => {
    refuseRepository(directory, new Set(entries.map((entry) => entry.name.toLowerCase())));
    let stickyOwner: number | undefined;
    if (dev !== undefined) {
      const folder = fs.lstatSync(directory);
      refuseProtected(fs, directory, dev, folder, parentStickyOwner);
      if (entries.length > 0) fs.accessSync(directory, fs.constants.W_OK | fs.constants.X_OK);
      stickyOwner = stickyForeignEuid(folder);
    }
    for (const entry of entries) {
      const target = NodePath.join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        if (stickyOwner !== undefined) {
          const stat = fs.lstatSync(target, { throwIfNoEntry: false });
          if (stat === undefined) continue;
          refuseProtected(fs, target, dev!, stat, stickyOwner);
        }
        links.push(target);
        knownLinks.add(target);
      } else if (entry.isDirectory()) inspect(target, dev, undefined, stickyOwner);
      else if (dev !== undefined)
        refuseProtected(fs, target, dev, fs.lstatSync(target), stickyOwner);
    }
  };
  try {
    for (const folder of folders) {
      // A folder swapped for a link since it was measured leads somewhere else.
      if (!fs.lstatSync(folder).isDirectory() || fs.realpathSync(folder) !== folder)
        throw new Error(`'${folder}' is not a folder in this worktree`);
      const names = fs.readdirSync(folder);
      let aside: string | undefined;
      let staged = 0;
      try {
        aside = fs.mkdtempSync(NodePath.join(folder, ".removing-"));
        asides.push(aside);
        for (const name of names) {
          const from = NodePath.join(folder, name);
          if (!isTag(from)) move(from, NodePath.join(aside, name));
          staged++;
        }
        plans.push({ folder, aside });
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code !== "ENOSPC") throw cause;
        // Sorted, so records of a finished install, such as `.package-lock.json`, go first.
        const rest = names
          .slice(staged)
          .filter((name) => !isTag(NodePath.join(folder, name)))
          .sort();
        // Renaming one entry needs no new folder. The rest stay: in a large folder, renaming them
        // all can run out of space too.
        if (aside === undefined && rest.length > 0) {
          const suffix = process.getBuiltinModule("node:crypto").randomBytes(3).toString("hex");
          const marker = NodePath.join(folder, `.removing-${suffix}`);
          try {
            move(NodePath.join(folder, rest[0]!), marker);
            rest.shift();
            aside = marker;
          } catch (markerCause) {
            // Freeing the disk matters more than marking the folder.
            if ((markerCause as NodeJS.ErrnoException).code !== "ENOSPC") throw markerCause;
          }
        }
        plans.push({ folder, aside, full: { names, rest } });
      }
    }
    // The last look before anything is deleted: a clone made since the folders were measured.
    for (const { folder, aside, full } of plans) {
      if (full === undefined) {
        inspect(aside!);
        continue;
      }
      refuseMountPoints(fs, folder);
      refuseRepository(folder, new Set(full.names.map((name) => name.toLowerCase())));
      const parentStat = fs.lstatSync(NodePath.dirname(folder));
      fs.accessSync(NodePath.dirname(folder), fs.constants.W_OK | fs.constants.X_OK);
      const deleted = new Set([...full.rest, "CACHEDIR.TAG"]);
      if (aside !== undefined) deleted.add(NodePath.basename(aside));
      const selected = fs
        .readdirSync(folder, { withFileTypes: true })
        .filter((entry) => deleted.has(entry.name));
      inspect(folder, fs.lstatSync(folder).dev, selected, stickyForeignEuid(parentStat));
      const flagTargets = selected
        .filter((entry) => !entry.isSymbolicLink())
        .map((entry) => NodePath.join(folder, entry.name));
      if (refuseImmutableFlags(fs, flagTargets, knownLinks, [folder]) !== "ok") {
        const folderStat = fs.lstatSync(folder);
        if (!folderStat.isSymbolicLink()) fs.chmodSync(folder, folderStat.mode);
        for (const target of flagTargets) chmodFallback(fs, target);
      }
    }
  } catch (cause) {
    // Something may have written the same name again. That one is newer, so the old one stays aside.
    for (const { from, to } of moved.toReversed())
      if (fs.lstatSync(from, { throwIfNoEntry: false }) === undefined) fs.renameSync(to, from);
    for (const aside of asides) if (fs.readdirSync(aside).length === 0) fs.rmdirSync(aside);
    throw cause;
  }
  // See removeWorktreeContents: moved junctions point nowhere, and rmSync can stop at them.
  for (const link of links) unlinkSymlinkIfPresent(fs, link);
  for (const { folder, aside, full } of plans) {
    const targets = (full?.rest ?? []).map((name) => NodePath.join(folder, name));
    if (aside !== undefined) targets.push(aside);
    for (const target of targets) deleteTree(target);
    // Anything written since the move is not what was measured, so it stays with its folder.
    const rest = fs.readdirSync(folder).map((name) => NodePath.join(folder, name));
    if (
      !rest.every(
        (entry) => tags.get(entry) === fs.lstatSync(entry, { throwIfNoEntry: false })?.mtimeMs,
      )
    )
      continue;
    for (const entry of rest) fs.rmSync(entry, { force: true });
    try {
      fs.rmdirSync(folder);
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== "ENOTEMPTY") throw cause;
    }
  }
}
