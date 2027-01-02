import * as NodeUtil from "node:util";

import { GitCommandError } from "@t3tools/contracts/git";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Stream from "effect/Stream";

import { parseGitfileTarget } from "../project/worktreeContainer.ts";
import type * as GitVcsDriver from "./GitVcsDriver.ts";
import { HEAD_FILES } from "./worktreeContentsWorker.ts";

const INDEX_LIST_MAX_BYTES = 64 * 1024 * 1024;
const STATUS_CHECK_MAX_BYTES = 64 * 1024;
const STDERR_CHARS = 2000;
const encodeFolders = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));
const CREATION_LOCK_REASON =
  /^t3-create-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
// Kept in the worktree's Git admin folder while its files move out, naming where they go. It
// outlasts a killed server and leaves with the worktree.
export const REMOVAL_MARK = "t3-removing";
// Git's own removal and the checks that mirror it share one bound.
export const WORKTREE_REMOVE_TIMEOUT_MS = 5 * 60_000;

// Git can report a clean worktree while a paused operation holds local edits in its autostash.
export const PAUSED_OPERATION_STATES = [
  "rebase-merge",
  "rebase-apply",
  "MERGE_HEAD",
  "MERGE_AUTOSTASH",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  // Holds the rest of a multi-commit pick or revert after `git commit` ends a conflict.
  "sequencer",
  "BISECT_LOG",
] as const;

/**
 * git-annex replaces a linked worktree's `.git` file with a symlink to its admin
 * directory, so its symlinks into `.git/annex` resolve. Git then refuses to remove it.
 */
const annexedAdminDir = Effect.fn("WorktreeRemoval.annexedAdminDir")(
  function* (worktreePath: string) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const adminDir = path.resolve(
      worktreePath,
      yield* fileSystem.readLink(path.join(worktreePath, ".git")),
    );
    const pointsBackTo = path.dirname(
      path.resolve(
        adminDir,
        (yield* fileSystem.readFileString(path.join(adminDir, "gitdir"))).trim(),
      ),
    );
    return (yield* fileSystem.realPath(pointsBackTo)) === (yield* fileSystem.realPath(worktreePath))
      ? Option.some(adminDir)
      : Option.none();
  },
  Effect.orElseSucceed(() => Option.none<string>()),
);

export const isLinkedWorktree = Effect.fn("WorktreeRemoval.isLinkedWorktree")(function* (
  worktreePath: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return (
    (yield* fileSystem.stat(path.join(worktreePath, ".git"))).type === "File" ||
    Option.isSome(yield* annexedAdminDir(worktreePath))
  );
});

/** A linked worktree's folder under its repository's `.git/worktrees`, read without Git. */
export const linkedAdminDir = Effect.fn("WorktreeRemoval.linkedAdminDir")(function* (
  worktreePath: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* fileSystem.readFileString(path.join(worktreePath, ".git")).pipe(
    Effect.map((contents) =>
      Option.map(Option.fromUndefinedOr(parseGitfileTarget(contents)), (target) =>
        path.resolve(worktreePath, target),
      ),
    ),
    Effect.catch(() => annexedAdminDir(worktreePath)),
  );
});

/** Whether everything in `from` is now in `to`. What `to` already has is newer, so it stays. */
const putBack = Effect.fnUntraced(function* (
  from: string,
  to: string,
): Effect.fn.Return<boolean, PlatformError.PlatformError, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  let emptied = true;
  for (const { name, type } of yield* fileSystem.readDirectoryEntries(from)) {
    const source = path.join(from, name);
    const target = path.join(to, name);
    const existing = yield* fileSystem
      .lstat(target)
      .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)));
    if (existing === null) yield* fileSystem.rename(source, target);
    else if (
      type !== "Directory" ||
      existing.type !== "Directory" ||
      // Files cannot be renamed into or out of a Btrfs subvolume, which has its own device number.
      (yield* fileSystem.lstat(source)).dev !== existing.dev ||
      !(yield* putBack(source, target))
    )
      emptied = false;
  }
  if (emptied) yield* fileSystem.remove(from, { recursive: true });
  return emptied;
});

const pathNormalizer = (isWindows: boolean) => (target: string) =>
  isWindows ? target.toLowerCase() : target;

/** Resolves `target`'s parent directory without following a symlink at `target` itself. */
const canonicalSiblingPath = Effect.fnUntraced(function* (target: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const parent = yield* fileSystem
    .realPath(path.dirname(target))
    .pipe(Effect.orElseSucceed(() => path.dirname(target)));
  return path.join(parent, path.basename(target));
});

/**
 * Resolves a symlink alias's destination without requiring the destination to exist (for example,
 * when whole-directory removal moved the target aside and left the alias dangling).
 */
export const resolveAliasDestination = Effect.fn("WorktreeRemoval.resolveAliasDestination")(
  function* (
    aliasPath: string,
    maxHops = 8,
  ): Effect.fn.Return<string | null, never, FileSystem.FileSystem | Path.Path> {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    let current = path.resolve(aliasPath);
    for (let hop = 0; hop < maxHops; hop++) {
      const stat = yield* fileSystem.lstat(current).pipe(Effect.orElseSucceed(() => null));
      if (stat?.type !== "SymbolicLink") {
        return hop === 0 ? null : yield* canonicalSiblingPath(current);
      }
      const linkTarget = yield* fileSystem.readLink(current).pipe(Effect.orElseSucceed(() => null));
      if (linkTarget === null) return null;
      current = path.resolve(path.dirname(current), linkTarget);
    }
    return null;
  },
);

const isRemovalAsideFor = (
  path: Path.Path,
  aside: string,
  worktreePath: string | null,
  normalize: (target: string) => string,
) => {
  if (!path.isAbsolute(aside)) return false;
  if (worktreePath === null) {
    return normalize(path.basename(aside)).includes(".removing-");
  }
  return (
    normalize(path.dirname(aside)) === normalize(path.dirname(worktreePath)) &&
    normalize(path.basename(aside)).startsWith(
      normalize(`${path.basename(worktreePath)}.removing-`),
    )
  );
};

/** True when `adminDir`'s removal marker still names an existing moved checkout sibling. */
export const hasPendingRemovalAside = Effect.fn("WorktreeRemoval.hasPendingRemovalAside")(
  function* (adminDir: string, worktreePath: string | null) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const aside = yield* fileSystem
      .readFileString(path.join(adminDir, REMOVAL_MARK))
      .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)));
    if (aside === null || !path.isAbsolute(aside)) return false;
    const isWindows = yield* HostProcess.isWindows;
    const normalize = pathNormalizer(isWindows);
    const canonicalAside = yield* canonicalSiblingPath(aside);
    const canonicalWorktree =
      worktreePath === null ? null : yield* canonicalSiblingPath(worktreePath);
    if (!isRemovalAsideFor(path, canonicalAside, canonicalWorktree, normalize)) return false;
    return yield* fileSystem.exists(canonicalAside).pipe(Effect.orElseSucceed(() => true));
  },
);

const gitdirMatchesWorktree = Effect.fnUntraced(function* (
  adminDir: string,
  expectedRoot: string,
  normalize: (target: string) => string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const gitdir = yield* fileSystem
    .readFileString(path.join(adminDir, "gitdir"))
    .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)));
  if (gitdir === null) return false;
  const backlink = path.resolve(adminDir, gitdir.trim());
  if (path.basename(backlink) !== ".git") return false;
  return normalize(yield* canonicalSiblingPath(path.dirname(backlink))) === normalize(expectedRoot);
});

const stoppedRemovalMatch = Effect.fnUntraced(function* (
  adminDir: string,
  aside: string,
  expectedRoot: string,
  normalize: (target: string) => string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const mark = yield* fileSystem
    .readFileString(path.join(adminDir, REMOVAL_MARK))
    .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)));
  if (mark === null || !path.isAbsolute(mark)) return null;
  if (normalize(yield* canonicalSiblingPath(mark)) !== normalize(aside)) return null;
  if (!(yield* gitdirMatchesWorktree(adminDir, expectedRoot, normalize))) return null;
  return { adminDir, aside, root: expectedRoot };
});

/**
 * Finds a stopped single-rename removal sibling for `worktreePath`, verifying that the sibling's
 * admin directory marker names the sibling and its `gitdir` backlink points back to
 * `worktreePath/.git` so a sibling like `topic.removing-old` is never mistaken for `topic`.
 */
const scanStoppedRemovalAside = Effect.fn("WorktreeRemoval.scanStoppedRemovalAside")(function* (
  worktreePath: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const parent = yield* fileSystem.realPath(path.dirname(worktreePath));
  const expectedRoot = path.join(parent, path.basename(worktreePath));
  const isWindows = yield* HostProcess.isWindows;
  const normalize = pathNormalizer(isWindows);
  const normalizedPrefix = normalize(`${path.basename(worktreePath)}.removing-`);
  const names = yield* fileSystem.readDirectory(parent);
  for (const name of names) {
    if (!normalize(name).startsWith(normalizedPrefix)) continue;
    const aside = path.join(parent, name);
    const stat = yield* fileSystem
      .lstat(aside)
      .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)));
    if (stat?.type !== "Directory") continue;
    const adminDir = Option.getOrNull(yield* linkedAdminDir(aside));
    if (adminDir === null) continue;
    const found = yield* stoppedRemovalMatch(adminDir, aside, expectedRoot, normalize);
    if (found !== null) return found;
  }
  return null;
});

export const findStoppedRemovalAside = Effect.fn("WorktreeRemoval.findStoppedRemovalAside")(
  (worktreePath: string) =>
    scanStoppedRemovalAside(worktreePath).pipe(Effect.orElseSucceed(() => null)),
);

/**
 * Finds a stopped single-rename removal aside through `<commonDir>/worktrees/` when the
 * worktree's parent directory allows search/rename (+wx) without listing (+r).
 */
const findStoppedRemovalInCommonDir = Effect.fn("WorktreeRemoval.findStoppedRemovalInCommonDir")(
  function* (commonDir: string, worktreePath: string) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const worktreesDir = path.join(commonDir, "worktrees");
    const entries = yield* fileSystem
      .readDirectory(worktreesDir)
      .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)));
    if (entries === null) return null;
    const expectedRoot = yield* canonicalSiblingPath(worktreePath);
    const isWindows = yield* HostProcess.isWindows;
    const normalize = pathNormalizer(isWindows);
    for (const entry of entries) {
      const adminDir = path.join(worktreesDir, entry);
      if (!(yield* gitdirMatchesWorktree(adminDir, expectedRoot, normalize))) continue;
      const mark = yield* fileSystem
        .readFileString(path.join(adminDir, REMOVAL_MARK))
        .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)));
      if (mark === null || !path.isAbsolute(mark)) continue;
      const normalizedAside = yield* canonicalSiblingPath(mark);
      if (!isRemovalAsideFor(path, normalizedAside, expectedRoot, normalize)) continue;
      const stat = yield* fileSystem
        .lstat(normalizedAside)
        .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)));
      if (stat?.type === "Directory") {
        return { adminDir, aside: normalizedAside, root: expectedRoot };
      }
    }
    return null;
  },
);

const isSameAdminDir = Effect.fnUntraced(function* (
  checkoutPath: string,
  adminDir: string,
  normalize: (target: string) => string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const currentAdmin = Option.getOrNull(yield* linkedAdminDir(checkoutPath));
  if (currentAdmin === null) return false;
  return yield* Effect.all([fileSystem.realPath(currentAdmin), fileSystem.realPath(adminDir)]).pipe(
    Effect.map(([a, b]) => normalize(a) === normalize(b)),
    Effect.orElseSucceed(() => false),
  );
});

const gitdirMatchesRealRoot = Effect.fnUntraced(function* (
  adminDir: string,
  realRoot: string,
  normalize: (target: string) => string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const gitdir = yield* fileSystem
    .readFileString(path.join(adminDir, "gitdir"))
    .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)));
  if (gitdir === null) return true;
  const backlink = path.resolve(adminDir, gitdir.trim());
  if (path.basename(backlink) !== ".git") return false;
  const backlinkRoot = yield* fileSystem
    .realPath(path.dirname(backlink))
    .pipe(Effect.orElseSucceed(() => null));
  return backlinkRoot !== null && normalize(backlinkRoot) === normalize(realRoot);
});

/**
 * Puts back the files of a removal that was killed while it moved them (see
 * `worktreeContentsWorker.ts`). Hold the worktree's workspace lease: a running removal has the
 * same mark. The worker finishes one folder before the next, so only the folders on one path are
 * split and every other one returns in a single rename.
 */
export const undoStoppedRemoval = Effect.fn("WorktreeRemoval.undoStoppedRemoval")(function* (
  worktreePath: string,
  adminDir: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const mark = path.join(adminDir, REMOVAL_MARK);
  const aside = yield* fileSystem
    .readFileString(mark)
    .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)));
  if (aside === null) return;
  const isWindows = yield* HostProcess.isWindows;
  const normalize = pathNormalizer(isWindows);
  // Strip any trailing slash so lstat inspects a symlink/junction itself rather than its target.
  const targetPath = path.resolve(worktreePath);
  const rootStat = yield* fileSystem
    .lstat(targetPath)
    .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)));
  let root = yield* canonicalSiblingPath(targetPath);
  let effectiveRootStat = rootStat;
  const canonicalAside = path.isAbsolute(aside) ? yield* canonicalSiblingPath(aside) : null;
  let matchesAside =
    canonicalAside !== null && isRemovalAsideFor(path, canonicalAside, root, normalize);
  if (rootStat?.type === "SymbolicLink" && canonicalAside !== null && !matchesAside) {
    // Follow a symlink alias only when its destination matches aside and belongs to this adminDir.
    const liveTarget = yield* fileSystem
      .realPath(targetPath)
      .pipe(Effect.orElseSucceed(() => null));
    const aliasTarget = liveTarget ?? (yield* resolveAliasDestination(targetPath));
    if (aliasTarget !== null && isRemovalAsideFor(path, canonicalAside, aliasTarget, normalize)) {
      const aliasTargetStat = yield* fileSystem
        .lstat(aliasTarget)
        .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)));
      const matchesLiveTarget =
        aliasTargetStat?.type === "Directory" &&
        (yield* isSameAdminDir(aliasTarget, adminDir, normalize)) &&
        (yield* gitdirMatchesRealRoot(adminDir, aliasTarget, normalize));
      const matchesDanglingTarget =
        aliasTargetStat === null &&
        (yield* gitdirMatchesWorktree(adminDir, aliasTarget, normalize)) &&
        (yield* isSameAdminDir(canonicalAside, adminDir, normalize));
      if (matchesLiveTarget || matchesDanglingTarget) {
        root = aliasTarget;
        effectiveRootStat = aliasTargetStat;
        matchesAside = true;
      }
    }
  }
  const asideStat =
    canonicalAside !== null && matchesAside
      ? yield* fileSystem
          .lstat(canonicalAside)
          .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)))
      : null;
  if (canonicalAside !== null && !matchesAside) {
    const existingAside = yield* fileSystem.lstat(canonicalAside).pipe(
      Effect.as(true),
      Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(false)),
      Effect.orElseSucceed(() => true),
    );
    if (existingAside) {
      return yield* PlatformError.systemError({
        _tag: "AlreadyExists",
        module: "FileSystem",
        method: "rename",
        pathOrDescriptor: canonicalAside,
        description: `removal aside '${canonicalAside}' does not match '${root}'`,
      });
    }
  }
  if (canonicalAside !== null && asideStat !== null && asideStat.type !== "Directory") {
    return yield* PlatformError.systemError({
      _tag: "AlreadyExists",
      module: "FileSystem",
      method: "rename",
      pathOrDescriptor: canonicalAside,
      description: `removal aside '${canonicalAside}' is not a directory`,
    });
  }
  // A mark cut short while it was written names no such folder, and nothing had moved yet.
  if (canonicalAside !== null && asideStat?.type === "Directory") {
    if (effectiveRootStat !== null && effectiveRootStat.type !== "Directory") {
      return yield* PlatformError.systemError({
        _tag: "AlreadyExists",
        module: "FileSystem",
        method: "rename",
        pathOrDescriptor: root,
        description: `another repository or worktree exists at '${root}'`,
      });
    }
    if (effectiveRootStat !== null) {
      const hasGitEntry = yield* fileSystem.lstat(path.join(root, ".git")).pipe(
        Effect.as(true),
        Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(false)),
      );
      if (hasGitEntry && !(yield* isSameAdminDir(root, adminDir, normalize))) {
        return yield* PlatformError.systemError({
          _tag: "AlreadyExists",
          module: "FileSystem",
          method: "rename",
          pathOrDescriptor: root,
          description: `another repository or worktree exists at '${root}'`,
        });
      }
    }
    yield* Effect.logWarning("undoing a stopped worktree removal", {
      worktreePath,
      aside: canonicalAside,
    });
    if (effectiveRootStat === null) yield* fileSystem.rename(canonicalAside, root);
    else if (!(yield* putBack(canonicalAside, root)))
      yield* Effect.logWarning("kept files a stopped worktree removal moved and that exist again", {
        worktreePath,
        aside: canonicalAside,
      });
  }
  // The worker's lock on HEAD is a link to what it locks, which a lock of Git's never is.
  for (const name of HEAD_FILES) {
    const file = path.join(adminDir, name);
    const lock = `${file}.lock`;
    const ours = yield* Effect.all([fileSystem.stat(file), fileSystem.stat(lock)]).pipe(
      Effect.map(
        ([a, b]) =>
          a.dev === b.dev && Option.isSome(a.ino) && a.ino.value === Option.getOrUndefined(b.ino),
      ),
      Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(false)),
    );
    if (ours) yield* fileSystem.remove(lock, { force: true });
  }
  yield* fileSystem.remove(mark, { force: true });
});

/**
 * Removing a worktree with `node_modules` in the server process would stall its other file I/O
 * for minutes. A child process removes the folders instead, or leaves them as they were and
 * returns why (see `worktreeContentsWorker.ts`).
 */
const runRemovalWorker = Effect.fn("WorktreeRemoval.runRemovalWorker")(function* (
  args: ReadonlyArray<string>,
  stdin?: string,
) {
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  // In a bundle import.meta.url is bin.mjs; development and tests use this source module.
  const entry = yield* path
    .fromFileUrl(
      new URL(import.meta.url.endsWith(".ts") ? "../bin.ts" : "./bin.mjs", import.meta.url),
    )
    .pipe(Effect.orDie);
  const child = yield* spawner.spawn(
    ChildProcess.make(
      yield* HostProcess.ExecutablePath,
      [...((yield* HostProcess.IsExecutable) ? [] : [entry]), ...args],
      {
        env: { ...(yield* HostProcess.Environment), ELECTRON_RUN_AS_NODE: "1" },
        stdin:
          stdin === undefined
            ? "ignore"
            : { stream: Stream.encodeText(Stream.make(stdin)), endOnDone: true },
        stdout: "ignore",
        stderr: "pipe",
      },
    ),
  );
  const [stderr, exitCode] = yield* Effect.all(
    [child.stderr.pipe(Stream.decodeText(), Stream.mkString), child.exitCode],
    { concurrency: 2 },
  );
  if (exitCode === 0) return undefined;
  // Node prints the message above its stack, so a tail alone can cut it off.
  const message = /^\w*Error: .+/m.exec(stderr);
  return (
    (message
      ? stderr.slice(message.index, message.index + STDERR_CHARS)
      : stderr.slice(-STDERR_CHARS)
    ).trim() || `exited with code ${exitCode}`
  );
}, Effect.scoped);

/**
 * Why `removeWorktreeContents` failed, built only from what is recognized in its output: its own
 * refusals, or a system error's code, operation and path. Anything else stays in the cause.
 */
const removalFailureReason = (output: string) => {
  const refused =
    /^Error: '(.+)' is (a mount point|on another filesystem|on another commit or branch now|in use by a Git command|still there after deleting it)$/m.exec(
      output,
    );
  if (refused) return `'${refused[1]}' is ${refused[2]}`;
  const stranded = /^Error: could not put back the files moved to '(.+)'$/m.exec(output);
  if (stranded) return `could not put back the files moved to '${stranded[1]}'`;
  const kept = /^Error: kept what was written to .+; the older copies are in '(.+)'$/m.exec(output);
  if (kept) return `files were written during the removal; the older copies are in '${kept[1]}'`;
  // `EACCES: permission denied, rename 'from' -> 'to'`, or `EACCES, Permission denied: 'path'`
  // from rmSync. `to` is left out: it is gone once the files are back.
  const failed =
    /^Error: (E[A-Z0-9]+)(?:: [^']+, ([a-z]+) '(.+?)'(?: -> '.*')?|, [^']+: '(.+)')$/m.exec(output);
  if (!failed) return undefined;
  const [, code, operation = "rm", source, removed] = failed;
  const known = [...NodeUtil.getSystemErrorMap().values()].find(([name]) => name === code);
  return known && `${code}: ${known[1]}, ${operation} '${source ?? removed}'`;
};

export class RebuildableFoldersRemovalError extends Schema.TaggedError<RebuildableFoldersRemovalError>()(
  "RebuildableFoldersRemovalError",
  { worktreePath: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not delete installed packages and build output";
  }
}

/** Deletes folders inside a worktree that stays (see `removeRebuildableFolders`). */
export const removeWorktreeRebuildableFolders = Effect.fn(
  "WorktreeRemoval.removeRebuildableFolders",
)(function* (worktreePath: string, folders: ReadonlyArray<string>) {
  const failed = (cause: unknown) => new RebuildableFoldersRemovalError({ worktreePath, cause });
  const failure = yield* runRemovalWorker(
    ["__remove-rebuildable-folders"],
    yield* encodeFolders(folders).pipe(Effect.orDie),
  ).pipe(
    Effect.mapError(failed),
    // Synchronous spawn throws arrive as defects.
    Effect.catchDefect((cause) => Effect.fail(failed(cause))),
  );
  if (failure !== undefined) return yield* failed(failure);
});

/**
 * Git drops a worktree's metadata even when it fails to delete the folder partway, leaving a
 * folder no repository lists; Git for Windows before 2.54 also follows NTFS junctions. So mirror
 * Git's removal checks, remove the folder whole or not at all, without following junctions, and
 * only then let Git remove the metadata.
 */
export const removeLinkedWorktree = Effect.fn("WorktreeRemoval.removeLinkedWorktree")(function* <
  A,
  E,
  R,
>(input: {
  readonly operation: string;
  readonly cwd: string;
  readonly worktreePath: string;
  readonly force: boolean;
  /** User-chosen force: lets the worker skip live-writer, mtime, and moveTree fallback checks. */
  readonly discard?: boolean;
  readonly allowUntracked?: boolean;
  /** From `readHeadState`. The worktree stays if its HEAD has moved since or is being moved. */
  readonly headState?: string | undefined;
  readonly execute: GitVcsDriver.GitVcsDriver["Service"]["execute"];
  readonly run: (args: ReadonlyArray<string>, cwd: string) => Effect.Effect<A, E, R>;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // Deleting through a symlink would only unlink the alias and leave the checkout.
  const worktreePath = yield* fileSystem
    .realPath(input.worktreePath)
    .pipe(Effect.orElseSucceed(() => input.worktreePath));
  const gitFile = path.join(worktreePath, ".git");
  // Git's own refusals, worded the way it prints them.
  const refuse = (message: string, cause?: unknown) =>
    new GitCommandError({
      operation: input.operation,
      command: "git worktree remove",
      cwd: input.cwd,
      detail: `fatal: ${message}`,
      ...(cause === undefined ? {} : { cause }),
    });
  const annexed = yield* annexedAdminDir(worktreePath);
  if (Option.isSome(annexed)) {
    const adminDir = annexed.value;
    const writeGitFile = fileSystem.writeFileString(gitFile, `gitdir: ${adminDir}\n`);
    // A kept worktree's annexed files resolve only through the symlink; a gitdir
    // file is the fallback when it cannot be recreated.
    yield* Effect.addFinalizer(() =>
      fileSystem.exists(worktreePath).pipe(
        Effect.flatMap((kept) =>
          kept
            ? fileSystem.remove(gitFile, { force: true }).pipe(
                Effect.andThen(fileSystem.symlink(adminDir, gitFile)),
                Effect.catch(() => writeGitFile),
              )
            : Effect.void,
        ),
        Effect.ignore,
      ),
    );
    yield* fileSystem.remove(gitFile).pipe(
      Effect.andThen(writeGitFile),
      Effect.mapError((cause) => refuse(`failed to replace '${gitFile}'`, cause)),
    );
  }
  const gitOutput = (cwd: string, args: ReadonlyArray<string>, env?: NodeJS.ProcessEnv) =>
    input
      .execute({
        operation: input.operation,
        cwd,
        args,
        maxOutputBytes: INDEX_LIST_MAX_BYTES,
        timeoutMs: WORKTREE_REMOVE_TIMEOUT_MS,
        ...(env === undefined ? {} : { env }),
      })
      .pipe(Effect.map((result) => result.stdout));
  // Windows paths ignore case. Elsewhere two repositories' paths can differ only in case,
  // so the files themselves are compared.
  const samePath = (yield* HostProcess.isWindows)
    ? (left: string, right: string) =>
        Effect.all([fileSystem.realPath(left), fileSystem.realPath(right)]).pipe(
          Effect.map(([a, b]) => a.toLowerCase() === b.toLowerCase()),
          Effect.orElseSucceed(() => false),
        )
    : (left: string, right: string) =>
        Effect.all([fileSystem.stat(left), fileSystem.stat(right)]).pipe(
          Effect.map(
            ([a, b]) =>
              a.dev === b.dev &&
              Option.isSome(a.ino) &&
              a.ino.value === Option.getOrUndefined(b.ino),
          ),
          Effect.orElseSucceed(() => false),
        );
  // Git counts the file's existence as a lock. T3 passes at most one
  // `--force`, which never removes a locked worktree. Anything but a
  // confirmed absence refuses.
  const refuseIfLocked = Effect.fn("WorktreeRemoval.refuseIfLocked")(function* (
    targetPath: string,
    targetAdminDir: string,
  ) {
    const lockFile = path.join(targetAdminDir, "locked");
    const locked = yield* fileSystem.stat(lockFile).pipe(
      Effect.as(true),
      Effect.catch((error) =>
        error.reason._tag === "NotFound"
          ? Effect.succeed(false)
          : Effect.fail(refuse(`cannot inspect the lock of '${targetPath}'`, error)),
      ),
    );
    if (!locked) return;
    const reason = (yield* fileSystem.readFileString(lockFile).pipe(Effect.option)).pipe(
      Option.map((text) => text.trim()),
      Option.getOrElse(() => ""),
    );
    // Storage cleanup reports only the first line. The reason alone cannot prove the lock is stale.
    if (CREATION_LOCK_REASON.test(reason)) {
      return yield* refuse(
        `cannot remove a locked working tree (${reason}). If T3 worktree creation was interrupted, confirm this is still your lock and that Git and all hooks have stopped. Save any local work, run 'git worktree unlock -- .' from the worktree root, then retry cleanup.`,
      );
    }
    return yield* refuse(
      reason === ""
        ? "cannot remove a locked working tree;\nuse 'remove -f -f' to override or unlock first"
        : `cannot remove a locked working tree, lock reason: ${reason}\nuse 'remove -f -f' to override or unlock first`,
    );
  });
  const belongsToRepository = (commonDir: string) =>
    samePath(input.cwd, commonDir).pipe(
      Effect.flatMap((same) =>
        same
          ? Effect.succeed(true)
          : gitOutput(input.cwd, ["rev-parse", "--git-common-dir"]).pipe(
              Effect.flatMap((stdout) =>
                samePath(path.resolve(input.cwd, stdout.replace(/\n$/, "")), commonDir),
              ),
              Effect.orElseSucceed(() => false),
            ),
      ),
    );
  let linked = yield* fileSystem.stat(gitFile).pipe(
    Effect.map((info) => info.type === "File"),
    Effect.orElseSucceed(() => false),
  );
  if (!linked) {
    const scanResult = yield* Effect.result(scanStoppedRemovalAside(worktreePath));
    let stopped = scanResult._tag === "Success" ? scanResult.success : null;
    if (stopped === null) {
      const repoCommonDir = yield* gitOutput(input.cwd, ["rev-parse", "--git-common-dir"]).pipe(
        Effect.map((stdout) => path.resolve(input.cwd, stdout.replace(/\n$/, ""))),
        Effect.orElseSucceed(() => null),
      );
      if (repoCommonDir !== null) {
        const commonLookup = yield* Effect.result(
          findStoppedRemovalInCommonDir(repoCommonDir, worktreePath),
        );
        if (commonLookup._tag === "Success") {
          stopped = commonLookup.success;
        } else if (scanResult._tag === "Failure" && scanResult.failure.reason._tag !== "NotFound") {
          return yield* refuse(
            `failed to check for an earlier removal of '${worktreePath}'`,
            commonLookup.failure,
          );
        }
      } else if (scanResult._tag === "Failure" && scanResult.failure.reason._tag !== "NotFound") {
        return yield* refuse(
          `failed to check for an earlier removal of '${worktreePath}'`,
          scanResult.failure,
        );
      }
    }
    if (stopped !== null) {
      const commonDir = yield* fileSystem
        .readFileString(path.join(stopped.adminDir, "commondir"))
        .pipe(
          Effect.map((text) => path.resolve(stopped.adminDir, text.trim())),
          Effect.catch(() =>
            gitOutput(stopped.aside, ["rev-parse", "--git-common-dir"]).pipe(
              Effect.map((stdout) => path.resolve(stopped.aside, stdout.replace(/\n$/, ""))),
            ),
          ),
          Effect.option,
        );
      const ownsStopped =
        Option.isSome(commonDir) &&
        (yield* belongsToRepository(commonDir.value)) &&
        (yield* samePath(path.dirname(stopped.adminDir), path.join(commonDir.value, "worktrees")));
      if (ownsStopped) {
        yield* refuseIfLocked(worktreePath, stopped.adminDir);
        yield* undoStoppedRemoval(worktreePath, stopped.adminDir).pipe(
          Effect.mapError((cause) =>
            refuse(`failed to undo an earlier removal of '${worktreePath}'`, cause),
          ),
        );
        linked = yield* fileSystem.stat(gitFile).pipe(
          Effect.map((info) => info.type === "File"),
          Effect.orElseSucceed(() => false),
        );
      }
    }
  }
  if (!linked) {
    return yield* input.run(
      [
        // Git's own check honors status.showUntrackedFiles=no and would delete untracked files.
        "-c",
        "status.showUntrackedFiles=normal",
        "worktree",
        "remove",
        ...(input.force ? ["--force"] : []),
        "--",
        worktreePath,
      ],
      input.cwd,
    );
  }

  // A registered worktree of this repository: its `.git` file names an admin
  // directory under the common `worktrees/`, whose `gitdir` points back.
  const notAWorktree = refuse(`'${worktreePath}' is not a working tree`);
  const adminDir = path.resolve(
    worktreePath,
    (yield* gitOutput(worktreePath, ["rev-parse", "--absolute-git-dir"]).pipe(
      Effect.mapError(() => notAWorktree),
    )).replace(/\n$/, ""),
  );
  // `safe.bareRepository=explicit` refuses to discover a bare repository from its own folder,
  // so the common directory comes from the worktree, and `cwd` only has to be or discover it.
  const commonDir = path.resolve(
    worktreePath,
    (yield* gitOutput(worktreePath, ["rev-parse", "--git-common-dir"])).replace(/\n$/, ""),
  );
  if (!(yield* belongsToRepository(commonDir))) return yield* notAWorktree;
  const pointsBack = yield* fileSystem.readFileString(path.join(adminDir, "gitdir")).pipe(
    // Folders, not `.git` files: a hard-linked copy of the checkout shares its `.git` file.
    Effect.flatMap((gitdir) => {
      const backlink = path.resolve(adminDir, gitdir.trim());
      return path.basename(backlink) === ".git"
        ? samePath(path.dirname(backlink), worktreePath)
        : Effect.succeed(false);
    }),
    Effect.orElseSucceed(() => false),
  );
  if (!pointsBack || !(yield* samePath(path.dirname(adminDir), path.join(commonDir, "worktrees"))))
    return yield* notAWorktree;
  yield* refuseIfLocked(worktreePath, adminDir);
  // Moving the rest aside as well would leave the first removal's files behind for good.
  yield* undoStoppedRemoval(worktreePath, adminDir).pipe(
    Effect.mapError((cause) =>
      refuse(`failed to undo an earlier removal of '${worktreePath}'`, cause),
    ),
  );
  if (!input.force) {
    // Bound like Git's own check, so `core.worktree` can't point it elsewhere.
    const boundEnv = { GIT_DIR: gitFile, GIT_WORK_TREE: worktreePath };
    const submodules = refuse("working trees containing submodules cannot be moved or removed");
    // An unreadable path counts as present, so a doubt refuses.
    const present = (target: string) =>
      fileSystem.exists(target).pipe(Effect.orElseSucceed(() => true));
    if (yield* present(path.join(adminDir, "modules"))) return yield* submodules;
    const index = yield* gitOutput(worktreePath, ["ls-files", "--stage", "-z"], boundEnv);
    for (const entry of index.split("\0")) {
      if (!entry.startsWith("160000 ")) continue;
      const submodule = entry.slice(entry.indexOf("\t") + 1);
      if (yield* present(path.join(worktreePath, submodule, ".git"))) return yield* submodules;
    }
    const status = yield* input.execute({
      operation: input.operation,
      cwd: worktreePath,
      args: [
        "status",
        "--porcelain",
        // Leave untracked files for the removal worker so a refusal or rollback keeps them.
        input.allowUntracked ? "--untracked-files=no" : "--untracked-files=normal",
        "--ignore-submodules=none",
      ],
      maxOutputBytes: STATUS_CHECK_MAX_BYTES,
      appendTruncationMarker: true,
      timeoutMs: WORKTREE_REMOVE_TIMEOUT_MS,
      env: boundEnv,
    });
    if (status.stdout !== "" || status.stdoutTruncated)
      return yield* refuse(
        `'${worktreePath}' contains modified or untracked files, use --force to delete it`,
      );
  }

  const failedToDelete = (cause: unknown) => refuse(`failed to delete '${worktreePath}'`, cause);
  const workerForce = input.discard ?? input.force;
  const folderFailure = yield* runRemovalWorker([
    "__remove-worktree-contents",
    ...(workerForce ? ["--force"] : []),
    worktreePath,
    path.join(adminDir, REMOVAL_MARK),
    String(process.pid),
    ...(input.headState === undefined ? [] : [input.headState]),
  ]).pipe(
    Effect.mapError(failedToDelete),
    // Synchronous spawn throws (such as E2BIG) arrive as defects.
    Effect.catchDefect((cause) => Effect.fail(failedToDelete(cause))),
  );
  if (folderFailure !== undefined) {
    const reason = removalFailureReason(folderFailure);
    return yield* refuse(
      `failed to delete '${worktreePath}'${reason === undefined ? "" : `: ${reason}`}`,
      folderFailure,
    );
  }
  // The folder is gone, so Git only drops the worktree's metadata. The caller's `cwd` may
  // have been inside it; the common Git directory survives, and is named explicitly
  // because `safe.bareRepository=explicit` refuses to discover it.
  return yield* input.run(
    [
      `--git-dir=${commonDir}`,
      "worktree",
      "remove",
      ...(input.force ? ["--force"] : []),
      "--",
      worktreePath,
    ],
    commonDir,
  );
}, Effect.scoped);
