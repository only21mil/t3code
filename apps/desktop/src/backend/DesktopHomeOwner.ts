// oxlint-disable effecttsgo/node-builtin-import -- Probes the server's native SQLite ownership lock and an SSH-launched server's command line.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeSqlite from "node:sqlite";
import * as NodeUtil from "node:util";

import { compareSemverVersions } from "@t3tools/shared/semver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as Electron from "electron";
import { msg } from "gt-i18n";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import { m } from "../i18n/messages.ts";
import {
  BACKEND_QUIT_STOP_TIMEOUT,
  DEFAULT_BACKEND_READINESS_TIMEOUT,
} from "./DesktopBackendManager.ts";

// The fields of the server's `server-runtime.json` that identify the owner of a T3 home.
const HomeOwnerRuntimeState = Schema.Struct({
  pid: Schema.Int,
  port: Schema.Int,
  serviceManaged: Schema.optional(Schema.Boolean),
  serverVersion: Schema.optional(Schema.String),
});
export type HomeOwner = typeof HomeOwnerRuntimeState.Type;

const execFile = NodeUtil.promisify(NodeChildProcess.execFile);

const decodeHomeOwner = Schema.decodeUnknownOption(Schema.fromJsonString(HomeOwnerRuntimeState));

/** Signal 0 only probes existence; EPERM still means alive. */
const isProcessAlive = (pid: number): boolean => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
};

/**
 * Whether a server holds the T3 home's ownership lock (an exclusive transaction on
 * `server-owner.sqlite`). A read-only read is refused with SQLITE_BUSY only while it is held.
 */
export const isHomeOwnershipLocked = Effect.fn("DesktopHomeOwner.isHomeOwnershipLocked")(
  function* () {
    const path = yield* Path.Path;
    const { stateDir } = yield* DesktopEnvironment.DesktopEnvironment;
    const lockPath = path.join(stateDir, "server-owner.sqlite");
    return yield* Effect.sync(() => {
      try {
        const db = new NodeSqlite.DatabaseSync(lockPath, { readOnly: true });
        try {
          db.exec("PRAGMA busy_timeout = 0");
          db.prepare("SELECT count(*) FROM sqlite_master").get();
          return false;
        } finally {
          db.close();
        }
      } catch (cause) {
        // Anything but SQLITE_BUSY (a missing file included) leaves the decision to the backend.
        return cause instanceof Error && "errcode" in cause && cause.errcode === 5;
      }
    });
  },
);

// A quitting app's backend holds the lock until it exits, which can outlast the relaunch of an update.
const HOME_OWNERSHIP_RELEASE_GRACE = Duration.sum(BACKEND_QUIT_STOP_TIMEOUT, Duration.seconds(3));
const HOME_OWNERSHIP_RELEASE_POLL_INTERVAL = Duration.millis(250);

/** Whether the ownership lock is free, or frees within the grace a shutting-down server needs. */
export const awaitHomeOwnershipRelease = Effect.fn("DesktopHomeOwner.awaitHomeOwnershipRelease")(
  function* () {
    while (yield* isHomeOwnershipLocked()) {
      yield* Effect.sleep(HOME_OWNERSHIP_RELEASE_POLL_INTERVAL);
    }
    return true;
  },
  Effect.timeoutOrElse({
    duration: HOME_OWNERSHIP_RELEASE_GRACE,
    orElse: () => Effect.succeed(false),
  }),
);

/** The live server recorded as owning the desktop's T3 home. Only call once the ownership lock is known held: a live PID alone may be reused. */
export const readLiveHomeOwner = Effect.fn("DesktopHomeOwner.readLiveHomeOwner")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* DesktopEnvironment.DesktopEnvironment;
  const raw = yield* fs
    .readFileString(path.join(stateDir, "server-runtime.json"))
    .pipe(Effect.option);
  return Option.flatMap(raw, decodeHomeOwner).pipe(
    Option.filter((owner) => isProcessAlive(owner.pid)),
  );
});

/**
 * The live owner once it has recorded itself. A starting server takes the lock first and writes its
 * record only when it serves HTTP, so a missing record under a held lock is given a server's startup time.
 */
export const awaitLiveHomeOwner = Effect.fn("DesktopHomeOwner.awaitLiveHomeOwner")(function* () {
  const deadline =
    (yield* Clock.currentTimeMillis) + Duration.toMillis(DEFAULT_BACKEND_READINESS_TIMEOUT);
  while (true) {
    const owner = yield* readLiveHomeOwner();
    if (
      Option.isSome(owner) ||
      (yield* Clock.currentTimeMillis) >= deadline ||
      !(yield* isHomeOwnershipLocked())
    ) {
      return owner;
    }
    yield* Effect.sleep(HOME_OWNERSHIP_RELEASE_POLL_INTERVAL);
  }
});

const SSH_LAUNCH_LOCK_WAIT = Duration.seconds(10);
const SSH_LAUNCH_LOCK_HOLD = Duration.minutes(2);
const SSH_LAUNCH_LOCK_MAX_IMMEDIATE_RETRIES = 3;

// Mirrors t3_claim_guard in packages/ssh/src/tunnel.ts: hold the verified
// regular-file guard fd 3 open until Node closes stdin (or exits).
const LAUNCH_LOCK_GUARD_SCRIPT = `
if command -v flock >/dev/null 2>&1; then
  flock -n 3 || exit 10
elif command -v perl >/dev/null 2>&1; then
  perl -MFcntl=:flock -e 'flock(STDOUT, LOCK_EX | LOCK_NB) or do {
    exit 10 if $!{EWOULDBLOCK};
    die "$!\\n";
  }' >&3 || exit $?
else
  exit 11
fi
printf 'locked\\n'
IFS= read -r _ || true
`;

type LaunchLockGuard = {
  readonly status: "guarded" | "unguarded" | "busy" | "invalid";
  readonly release: Effect.Effect<void>;
};

const NON_REGULAR_GUARD_ERROR_CODES = new Set(["ELOOP", "EISDIR", "ENXIO", "EOPNOTSUPP"]);

const openRegularGuardFile = (guardPath: string): number | undefined => {
  const flags =
    NodeFS.constants.O_WRONLY |
    NodeFS.constants.O_CREAT |
    NodeFS.constants.O_APPEND |
    (NodeFS.constants.O_NOFOLLOW ?? 0) |
    (NodeFS.constants.O_NONBLOCK ?? 0);
  let fd: number | undefined;
  try {
    fd = NodeFS.openSync(guardPath, flags, 0o600);
    if (!NodeFS.fstatSync(fd).isFile()) {
      NodeFS.closeSync(fd);
      return undefined;
    }
    return fd;
  } catch (error) {
    if (fd !== undefined) {
      try {
        NodeFS.closeSync(fd);
      } catch {}
    }
    const code = error instanceof Error && "code" in error ? String(error.code) : undefined;
    if (code !== undefined && NON_REGULAR_GUARD_ERROR_CODES.has(code)) {
      return undefined;
    }
    throw error;
  }
};

const killGuardChild = (child: NodeChildProcess.ChildProcess, isWindows: boolean): void => {
  try {
    child.stdin?.end();
  } catch {}
  if (!isWindows && child.pid !== undefined) {
    try {
      process.kill(-child.pid, "SIGKILL");
      return;
    } catch {}
  }
  try {
    child.kill("SIGKILL");
  } catch {}
};

const spawnGuardChild = (
  guardPath: string,
  isWindows: boolean,
):
  | { readonly _tag: "invalid" }
  | { readonly _tag: "busy" }
  | { readonly _tag: "spawned"; readonly child: NodeChildProcess.ChildProcess } => {
  let guardFd: number | undefined;
  try {
    guardFd = openRegularGuardFile(guardPath);
    if (guardFd === undefined) return { _tag: "invalid" };
  } catch {
    return { _tag: "busy" };
  }
  try {
    const child = NodeChildProcess.spawn("sh", ["-c", LAUNCH_LOCK_GUARD_SCRIPT], {
      stdio: ["pipe", "pipe", "ignore", guardFd],
      detached: !isWindows,
    });
    return { _tag: "spawned", child };
  } catch {
    return { _tag: "busy" };
  } finally {
    try {
      NodeFS.closeSync(guardFd);
    } catch {}
  }
};

const acquireLaunchLockGuard = Effect.fn("DesktopHomeOwner.acquireLaunchLockGuard")(function* (
  guardPath: string,
  timeoutMs: number,
  isWindows: boolean,
): Effect.fn.Return<LaunchLockGuard> {
  if (timeoutMs <= 0) {
    return { status: "busy", release: Effect.void };
  }
  const spawned = spawnGuardChild(guardPath, isWindows);
  if (spawned._tag !== "spawned") {
    return { status: spawned._tag, release: Effect.void };
  }
  const { child } = spawned;
  const stdin = child.stdin;
  const stdout = child.stdout;
  if (stdin === null || stdout === null) {
    killGuardChild(child, isWindows);
    return { status: "busy", release: Effect.void };
  }
  stdin.on("error", () => {});
  const release = Effect.callback<void>((resumeRelease) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resumeRelease(Effect.void);
      return;
    }
    child.once("close", () => resumeRelease(Effect.void));
    stdin.end();
  }).pipe(
    Effect.timeoutOrElse({
      duration: Duration.seconds(1),
      orElse: () => Effect.sync(() => killGuardChild(child, isWindows)),
    }),
  );
  const waitForGuard = Effect.callback<LaunchLockGuard>((resume) => {
    let settled = false;
    let output = "";
    const finish = (guard: LaunchLockGuard) => {
      if (settled) return;
      settled = true;
      resume(Effect.succeed(guard));
    };
    stdout.setEncoding("utf8");
    stdout.on("data", (chunk: string) => {
      output += chunk;
      if (output.includes("locked\n")) {
        finish({ status: "guarded", release });
      }
    });
    child.once("error", () => {
      finish({ status: "busy", release: Effect.void });
    });
    child.once("exit", (code) => {
      if (code === 11) {
        finish({ status: "unguarded", release: Effect.void });
        return;
      }
      finish({ status: "busy", release: Effect.void });
    });
    return Effect.sync(() => {
      if (!settled) {
        settled = true;
        killGuardChild(child, isWindows);
      }
    });
  });
  return yield* waitForGuard.pipe(
    Effect.timeoutOrElse({
      duration: Duration.millis(Math.max(1, Math.ceil(timeoutMs))),
      orElse: () =>
        Effect.sync(() => killGuardChild(child, isWindows)).pipe(
          Effect.as<LaunchLockGuard>({ status: "busy", release: Effect.void }),
        ),
    }),
  );
});

/**
 * Matches serverOwnerMachine.ts: boot and PID namespace identify where a PID is meaningful.
 * Linux only; elsewhere machine identity cannot be established and stale locks fail closed.
 */
const localMachineId = (): string | undefined => {
  try {
    const bootId = NodeFS.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    const pidNs = NodeFS.readlinkSync("/proc/self/ns/pid");
    const id = `${bootId}-${pidNs}`.replace(/[^a-z0-9-]/gi, "");
    return id.length > 0 ? id : undefined;
  } catch {
    return undefined;
  }
};

const parseLockPid = (contents: string): number | undefined => {
  const trimmed = contents.trim();
  // Match t3_pid_alive in packages/ssh/src/tunnel.ts: reject empty, leading zeros, and non-digits.
  if (!/^[1-9]\d*$/u.test(trimmed)) return undefined;
  const pid = Number(trimmed);
  return Number.isSafeInteger(pid) ? pid : undefined;
};

const createExclusive = (fs: FileSystem.FileSystem, filePath: string, contents: string) =>
  fs.writeFileString(filePath, contents, { flag: "wx", mode: 0o600 }).pipe(
    Effect.as("created" as const),
    Effect.catchTags({
      PlatformError: (error) =>
        Effect.succeed(
          error.reason._tag === "AlreadyExists" ? ("exists" as const) : ("error" as const),
        ),
    }),
  );

const removeIfOwned = Effect.fn("DesktopHomeOwner.removeIfOwned")(
  function* (
    fs: FileSystem.FileSystem,
    filePath: string,
    expected: string,
    expectedIno?: Option.Option<bigint>,
  ) {
    const current = yield* readLaunchLockFile(fs, filePath);
    if (current._tag !== "content" || current.value !== expected) return;
    if (
      expectedIno !== undefined &&
      Option.isSome(expectedIno) &&
      Option.getOrUndefined(current.ino) !== expectedIno.value
    ) {
      return;
    }
    yield* fs.remove(filePath);
  },
  (effect) => Effect.ignore(effect),
);

const removeLockWithOwner = Effect.fn("DesktopHomeOwner.removeLockWithOwner")(
  function* (
    fs: FileSystem.FileSystem,
    filePath: string,
    expected: string,
    expectedOwner: string | undefined,
    expectedIno: Option.Option<bigint>,
  ) {
    const current = yield* readLaunchLockFile(fs, filePath);
    if (current._tag !== "content" || current.value !== expected) return;
    if (Option.isSome(expectedIno) && Option.getOrUndefined(current.ino) !== expectedIno.value) {
      return;
    }
    if (expectedOwner !== undefined) {
      yield* removeIfOwned(fs, `${filePath}.owner`, expectedOwner);
    }
    yield* fs.remove(filePath);
  },
  (effect) => Effect.ignore(effect),
);

const writeLockOwner = Effect.fn("DesktopHomeOwner.writeLockOwner")(function* (
  fs: FileSystem.FileSystem,
  filePath: string,
  lockContents: string,
  machineId: string | undefined,
) {
  const stat = yield* fs.stat(filePath).pipe(Effect.option);
  const ino = Option.flatMap(stat, (info) => info.ino);
  if (machineId === undefined || Option.isNone(ino)) {
    return { ownerContents: undefined, ino };
  }
  const pid = lockContents.trim();
  const ownerContents = `${pid} ${machineId} ${ino.value.toString()}\n`;
  const ownerPath = `${filePath}.owner`;
  const tmpPath = `${ownerPath}.${pid}.${NodeCrypto.randomUUID()}`;
  const written = yield* Effect.acquireUseRelease(
    fs.writeFileString(tmpPath, ownerContents, { flag: "wx", mode: 0o600 }),
    () => fs.rename(tmpPath, ownerPath),
    (_, exit) => (Exit.isSuccess(exit) ? Effect.void : fs.remove(tmpPath).pipe(Effect.ignore)),
  ).pipe(
    Effect.as(ownerContents),
    Effect.orElseSucceed(() => undefined),
  );
  return { ownerContents: written, ino };
});

const readLaunchLockFile = Effect.fn("DesktopHomeOwner.readLaunchLockFile")(function* (
  fs: FileSystem.FileSystem,
  filePath: string,
) {
  const link = yield* fs.readLink(filePath).pipe(Effect.result);
  if (Result.isSuccess(link)) return { _tag: "symlink" as const };
  const stat = yield* fs.stat(filePath).pipe(Effect.result);
  if (Result.isFailure(stat)) {
    return stat.failure.reason._tag === "NotFound"
      ? { _tag: "missing" as const }
      : { _tag: "error" as const };
  }
  if (stat.success.type !== "File") return { _tag: "error" as const };
  const raw = yield* fs.readFileString(filePath).pipe(Effect.result);
  if (Result.isFailure(raw)) {
    return raw.failure.reason._tag === "NotFound"
      ? { _tag: "missing" as const }
      : { _tag: "error" as const };
  }
  return { _tag: "content" as const, value: raw.success, ino: stat.success.ino };
});

/**
 * Returns the exact `.owner` record only when it proves a dead process in this boot and PID
 * namespace owns this exact lock inode. Otherwise fail closed so an unguarded launcher on another
 * host sharing the home is never treated as abandoned.
 */
const readVerifiedSameMachineDeadOwner = Effect.fn(
  "DesktopHomeOwner.readVerifiedSameMachineDeadOwner",
)(function* (
  fs: FileSystem.FileSystem,
  filePath: string,
  contents: string,
  ino: Option.Option<bigint>,
  machineId: string | undefined,
) {
  if (machineId === undefined || Option.isNone(ino)) return undefined;
  const pid = parseLockPid(contents);
  if (pid === undefined || isProcessAlive(pid)) return undefined;
  const owner = yield* readLaunchLockFile(fs, `${filePath}.owner`);
  if (owner._tag !== "content") return undefined;
  const match = /^([1-9]\d*) ([A-Za-z0-9-]+) (\d+)$/u.exec(owner.value.trim());
  if (match === null) return undefined;
  if (match[1] !== String(pid) || match[2] !== machineId || match[3] !== ino.value.toString()) {
    return undefined;
  }
  return owner.value;
});

const isReleasing = (fs: FileSystem.FileSystem, lockPath: string, owner: string) =>
  /^\d+$/u.test(owner)
    ? fs.exists(`${lockPath}.releasing.${owner}`).pipe(Effect.orElseSucceed(() => true))
    : Effect.succeed(false);

type ClaimedLockMeta = {
  readonly ownerContents: string | undefined;
  readonly ino: Option.Option<bigint>;
};

type AcquiredLaunchLock = ClaimedLockMeta & {
  readonly release: Effect.Effect<void>;
};

const acquireLaunchLock = Effect.fn("DesktopHomeOwner.acquireLaunchLock")(function* (
  lockPath: string,
  lockContents: string,
): Effect.fn.Return<AcquiredLaunchLock | undefined, never, FileSystem.FileSystem | Scope.Scope> {
  const fs = yield* FileSystem.FileSystem;
  const isWindows = (yield* HostProcess.Platform) === "win32";
  const guardPath = `${lockPath}.guard`;
  const breakPath = `${lockPath}.break`;
  const machineId = localMachineId();
  const deadline = (yield* Clock.currentTimeMillis) + Duration.toMillis(SSH_LAUNCH_LOCK_WAIT);
  let immediateRetries = 0;

  const finalizeAcquiredLock = Effect.fn("DesktopHomeOwner.finalizeAcquiredLock")(function* (
    meta: ClaimedLockMeta,
    guardRelease: Effect.Effect<void>,
  ): Effect.fn.Return<AcquiredLaunchLock, never, Scope.Scope> {
    const release = yield* Effect.cached(
      Effect.uninterruptible(
        removeLockWithOwner(fs, lockPath, lockContents, meta.ownerContents, meta.ino).pipe(
          Effect.ensuring(guardRelease),
        ),
      ),
    );
    yield* Effect.addFinalizer(() => release);
    return { ...meta, release };
  });

  type RecoveryResult =
    | { readonly _tag: "acquired"; readonly lock: ClaimedLockMeta }
    | { readonly _tag: "retry" }
    | { readonly _tag: "wait" };

  const tryRecoverUnderBreak = () =>
    Effect.acquireUseRelease(
      Effect.gen(function* () {
        const breakState = yield* createExclusive(fs, breakPath, lockContents);
        if (breakState !== "created") {
          return { breakState, ownerContents: undefined, ino: Option.none<bigint>() };
        }
        const meta = yield* writeLockOwner(fs, breakPath, lockContents, machineId);
        return { breakState, ...meta };
      }),
      (breakClaim): Effect.Effect<RecoveryResult> =>
        Effect.gen(function* () {
          if (breakClaim.breakState === "error") return { _tag: "wait" as const };
          if (breakClaim.breakState === "exists") {
            const existingBreak = yield* readLaunchLockFile(fs, breakPath);
            if (existingBreak._tag === "missing") return { _tag: "retry" as const };
            if (existingBreak._tag !== "content") return { _tag: "wait" as const };
            const breakOwner = yield* readVerifiedSameMachineDeadOwner(
              fs,
              breakPath,
              existingBreak.value,
              existingBreak.ino,
              machineId,
            );
            if (breakOwner === undefined) return { _tag: "wait" as const };
            // Older launchers serialize stale removal only on .break; leave an
            // abandoned marker in place and rely on the flock guard to proceed.
          }

          const current = yield* readLaunchLockFile(fs, lockPath);
          if (current._tag === "missing") return { _tag: "retry" as const };
          if (current._tag !== "content") return { _tag: "wait" as const };
          const owner = current.value.trim();
          const currentOwner = yield* readVerifiedSameMachineDeadOwner(
            fs,
            lockPath,
            current.value,
            current.ino,
            machineId,
          );
          if (currentOwner === undefined) return { _tag: "wait" as const };
          if (yield* isReleasing(fs, lockPath, owner)) return { _tag: "wait" as const };

          const confirmed = yield* readLaunchLockFile(fs, lockPath);
          if (confirmed._tag === "missing") return { _tag: "retry" as const };
          if (
            confirmed._tag !== "content" ||
            confirmed.value !== current.value ||
            Option.getOrUndefined(confirmed.ino) !== Option.getOrUndefined(current.ino)
          ) {
            return { _tag: "retry" as const };
          }
          const confirmedOwner = yield* readVerifiedSameMachineDeadOwner(
            fs,
            lockPath,
            confirmed.value,
            confirmed.ino,
            machineId,
          );
          if (confirmedOwner === undefined || confirmedOwner !== currentOwner) {
            return { _tag: "retry" as const };
          }
          yield* removeIfOwned(fs, `${lockPath}.owner`, confirmedOwner);
          const removed = yield* fs.remove(lockPath).pipe(Effect.result);
          if (Result.isFailure(removed) && removed.failure.reason._tag !== "NotFound") {
            return { _tag: "wait" as const };
          }
          const reclaimed = yield* createExclusive(fs, lockPath, lockContents);
          if (reclaimed === "created") {
            const lock = yield* writeLockOwner(fs, lockPath, lockContents, machineId);
            return { _tag: "acquired" as const, lock };
          }
          return reclaimed === "exists" ? { _tag: "retry" as const } : { _tag: "wait" as const };
        }),
      (breakClaim) =>
        breakClaim.breakState === "created"
          ? removeLockWithOwner(
              fs,
              breakPath,
              lockContents,
              breakClaim.ownerContents,
              breakClaim.ino,
            )
          : Effect.void,
    );

  while (true) {
    const createResult = yield* createExclusive(fs, lockPath, lockContents);
    if (createResult === "created") {
      return yield* Effect.uninterruptible(
        writeLockOwner(fs, lockPath, lockContents, machineId).pipe(
          Effect.flatMap((meta) => finalizeAcquiredLock(meta, Effect.void)),
        ),
      );
    }

    let outcome: "retry" | "wait" = "wait";
    if (createResult === "exists") {
      // Fast check without spawning the guard process while a live or unverified owner holds the lock.
      const observed = yield* readLaunchLockFile(fs, lockPath);
      if (observed._tag === "missing") {
        outcome = "retry";
      } else if (observed._tag === "content") {
        const owner = observed.value.trim();
        const verifiedOwner = yield* readVerifiedSameMachineDeadOwner(
          fs,
          lockPath,
          observed.value,
          observed.ino,
          machineId,
        );
        if (verifiedOwner !== undefined && !(yield* isReleasing(fs, lockPath, owner))) {
          const guardBudget = deadline - (yield* Clock.currentTimeMillis);
          if (guardBudget <= 0) return undefined;
          const recovered = yield* Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              const guard = yield* restore(
                acquireLaunchLockGuard(guardPath, guardBudget, isWindows),
              );
              let transferGuard = false;
              const body: Effect.Effect<
                | { readonly _tag: "acquired"; readonly lock: AcquiredLaunchLock }
                | { readonly _tag: "retry" | "wait" | "invalid" },
                never,
                Scope.Scope
              > =
                guard.status === "invalid" || guard.status === "unguarded"
                  ? Effect.succeed({ _tag: "invalid" as const })
                  : guard.status === "busy"
                    ? Effect.succeed({ _tag: "wait" as const })
                    : Effect.gen(function* () {
                        const result = yield* tryRecoverUnderBreak();
                        if (result._tag !== "acquired") return result;
                        const lock = yield* finalizeAcquiredLock(result.lock, guard.release);
                        // Keep the guard held through release so another namespace cannot
                        // delete the reclaimed lock while this desktop finishes handoff.
                        transferGuard = true;
                        return { _tag: "acquired" as const, lock };
                      });
              return yield* body.pipe(
                Effect.ensuring(
                  Effect.suspend(() => (transferGuard ? Effect.void : guard.release)),
                ),
              );
            }),
          );
          if (recovered._tag === "acquired") return recovered.lock;
          if (recovered._tag === "invalid") return undefined;
          outcome = recovered._tag;
        }
      }
    }

    const remaining = deadline - (yield* Clock.currentTimeMillis);
    if (remaining <= 0) return undefined;
    if (outcome === "retry" && immediateRetries < SSH_LAUNCH_LOCK_MAX_IMMEDIATE_RETRIES) {
      immediateRetries += 1;
      continue;
    }
    immediateRetries = 0;
    yield* Effect.sleep(
      Duration.millis(Math.min(Duration.toMillis(HOME_OWNERSHIP_RELEASE_POLL_INTERVAL), remaining)),
    );
  }
});

// The SSH launch script in packages/ssh starts exactly this command line.
const isSshLaunchedServe = (pid: number) =>
  Effect.tryPromise({
    try: () => execFile("ps", ["-ww", "-o", "args=", "-p", String(pid)]),
    catch: () => undefined,
  }).pipe(
    Effect.match({
      onFailure: () => false,
      onSuccess: ({ stdout }) => / serve --host 127\.0\.0\.1 --port \d/u.test(stdout),
    }),
  );

/**
 * A server that a T3 Code app on another machine launched over SSH, recorded as `managed`
 * under `<home>/ssh-launch/<key>/`. A newer one may have migrated the database past this app.
 */
const isYieldingSshServer = Effect.fn("DesktopHomeOwner.isYieldingSshServer")(function* (
  owner: HomeOwner,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { baseDir, appVersion } = yield* DesktopEnvironment.DesktopEnvironment;
  if (
    owner.serviceManaged === true ||
    owner.serverVersion === undefined ||
    compareSemverVersions(owner.serverVersion, appVersion) > 0
  ) {
    return false;
  }
  const launchDir = path.join(baseDir, "ssh-launch");
  const read = (file: string) =>
    fs.readFileString(path.join(launchDir, file)).pipe(
      Effect.map((text) => text.trim()),
      Effect.orElseSucceed(() => ""),
    );
  for (const key of yield* fs.readDirectory(launchDir).pipe(Effect.orElseSucceed(() => []))) {
    if (
      (yield* read(path.join(key, "managed"))) === "managed" &&
      (yield* read(path.join(key, "pid"))) === String(owner.pid)
    ) {
      return yield* isSshLaunchedServe(owner.pid);
    }
  }
  return false;
});

/**
 * Stops a server that another machine's T3 Code app launched over SSH on this home, so this app
 * can own it. That app restarts its server through the launch script, which waits on the launch
 * lock held here until this app's backend owns the home, and then adopts that backend instead.
 */
export const reclaimHomeFromSshServer = Effect.fn("DesktopHomeOwner.reclaimHomeFromSshServer")(
  function* () {
    if (!(yield* isHomeOwnershipLocked())) return false;
    const owner = yield* readLiveHomeOwner();
    if (Option.isNone(owner) || !(yield* isYieldingSshServer(owner.value))) return false;

    const path = yield* Path.Path;
    const { baseDir } = yield* DesktopEnvironment.DesktopEnvironment;
    const lockPath = path.join(baseDir, "ssh-launch", ".launch.lock");
    const lockContents = `${process.pid}\n`;
    const lock = yield* acquireLaunchLock(lockPath, lockContents);
    if (lock === undefined) return false;
    // A launch that held the lock may have replaced that server.
    if (Option.getOrUndefined(yield* readLiveHomeOwner())?.pid !== owner.value.pid) {
      yield* lock.release;
      return false;
    }

    yield* Effect.logInfo("stopping a server launched over SSH to use this T3 home", owner.value);
    yield* Effect.try({
      try: () => process.kill(owner.value.pid, "SIGTERM"),
      catch: () => undefined,
    }).pipe(Effect.ignore);
    if (!(yield* awaitHomeOwnershipRelease())) {
      yield* lock.release;
      return false;
    }
    yield* Effect.gen(function* () {
      while (!(yield* isHomeOwnershipLocked())) {
        yield* Effect.sleep(HOME_OWNERSHIP_RELEASE_POLL_INTERVAL);
      }
    }).pipe(
      Effect.timeoutOption(SSH_LAUNCH_LOCK_HOLD),
      Effect.ensuring(lock.release),
      Effect.forkScoped,
    );
    return true;
  },
);

/**
 * Whether this app can own its T3 home: the lock frees within the release grace, or its owner is
 * reclaimable from SSH. Reclaim is retried because an SSH server may record itself while we wait.
 * An owner without a live record is still starting, so it gets a server's startup time instead.
 */
export const awaitHomeAvailable = Effect.fn("DesktopHomeOwner.awaitHomeAvailable")(function* () {
  const startedAt = yield* Clock.currentTimeMillis;
  while (yield* isHomeOwnershipLocked()) {
    // Read before reclaiming, so a server that records itself in between is tried again.
    const owner = yield* readLiveHomeOwner();
    if (yield* reclaimHomeFromSshServer()) return true;
    const limit = Option.isSome(owner)
      ? HOME_OWNERSHIP_RELEASE_GRACE
      : DEFAULT_BACKEND_READINESS_TIMEOUT;
    if ((yield* Clock.currentTimeMillis) - startedAt >= Duration.toMillis(limit)) return false;
    yield* Effect.sleep(HOME_OWNERSHIP_RELEASE_POLL_INTERVAL);
  }
  return true;
});

/**
 * For a home whose owner is unknown. `baseDir` is the T3 home itself (not its `userdata`), or null
 * when the backend's home is not known here, as for a WSL distro without an absolute T3CODE_HOME.
 */
export const unknownHomeOwnerMessage = (baseDir: string | null): string =>
  baseDir === null
    ? m(
        msg(
          "Another T3 Code server, such as the background service, is using this data directory, or an older background service is set up for it. Stop that server or try `t3 update`. If the older launcher cannot update, run `t3 service uninstall` and optionally reinstall with `t3 service install` from a current CLI. Use `npx t3@latest` if `t3` is missing or outdated, and pass `--base-dir` with the service's T3 home to each command. Then reopen T3 Code. You can also set a separate T3CODE_HOME and pair with the running server.",
        ),
      )
    : m(
        msg`Another T3 Code server, such as the background service, is using this data directory, or an older background service is set up for it. Stop that server or try \`t3 update\`. If the older launcher cannot update, run \`t3 service uninstall\` and optionally reinstall with \`t3 service install\` from a current CLI. Use \`npx t3@latest\` if \`t3\` is missing or outdated, and pass \`${{ flag: `--base-dir "${baseDir}"` }}\` to each command. Then reopen T3 Code. You can also set a separate T3CODE_HOME and pair with the running server.`,
      );

/** `baseDir` is the T3 home itself, not its `userdata` state directory. */
export const homeOwnedMessage = (owner: Option.Option<HomeOwner>, baseDir: string): string => {
  const uninstallCommand = `t3 service uninstall --base-dir "${baseDir}"`;
  return Option.match(owner, {
    onNone: () => unknownHomeOwnerMessage(baseDir),
    onSome: (owner) => {
      const variables = {
        pid: String(owner.pid),
        port: String(owner.port),
        version: owner.serverVersion ?? "",
      };
      if (owner.serviceManaged) {
        return owner.serverVersion
          ? m(
              msg`The T3 Code background service is using this T3 home (PID ${{ pid: variables.pid }}, port ${{ port: variables.port }}, version ${{ version: variables.version }}). Stop it with \`${{ command: uninstallCommand }}\` and reopen T3 Code. You can also set a separate T3CODE_HOME and pair with the running server.`,
            )
          : m(
              msg`The T3 Code background service is using this T3 home (PID ${{ pid: variables.pid }}, port ${{ port: variables.port }}). Stop it with \`${{ command: uninstallCommand }}\` and reopen T3 Code. You can also set a separate T3CODE_HOME and pair with the running server.`,
            );
      }
      return owner.serverVersion
        ? m(
            msg`Another T3 Code server (for example \`t3 serve\`, or one started over SSH) is using this T3 home (PID ${{ pid: variables.pid }}, port ${{ port: variables.port }}, version ${{ version: variables.version }}). If a T3 Code app on another machine started it over SSH, that app restarts it: remove or disconnect that SSH environment there, or quit that app. Then stop the server, and reopen T3 Code. You can also set a separate T3CODE_HOME and pair with the running server.`,
          )
        : m(
            msg`Another T3 Code server (for example \`t3 serve\`, or one started over SSH) is using this T3 home (PID ${{ pid: variables.pid }}, port ${{ port: variables.port }}). If a T3 Code app on another machine started it over SSH, that app restarts it: remove or disconnect that SSH environment there, or quit that app. Then stop the server, and reopen T3 Code. You can also set a separate T3CODE_HOME and pair with the running server.`,
          );
    },
  });
};

export const TURN_OFF_LOCAL_ENVIRONMENT_RESPONSE = 0;

/** Offers to open without a local server while the background service owns this T3 home. */
export const serviceOwnedHomePrompt = (): Electron.MessageBoxOptions => ({
  type: "warning",
  message: m(msg("Turn off local environment?")),
  detail: m(
    msg(
      "The background service is already running, so T3 Code can't start its own server. The service keeps running, and you can connect to it in Settings → Environments.",
    ),
  ),
  buttons: [m(msg("Turn off and open")), m(msg({ context: "button, quits the app" })`Quit`)],
  defaultId: TURN_OFF_LOCAL_ENVIRONMENT_RESPONSE,
  cancelId: 1,
});
