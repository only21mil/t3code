// oxlint-disable effecttsgo/node-builtin-import -- Probes the server's native SQLite ownership lock and an SSH-launched server's command line.
import * as NodeChildProcess from "node:child_process";
import * as NodeSqlite from "node:sqlite";
import * as NodeUtil from "node:util";

import { compareSemverVersions } from "@t3tools/shared/semver";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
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
const SSH_LAUNCH_LOCK_EMPTY_POLLS = 5;
const SSH_LAUNCH_LOCK_MAX_IMMEDIATE_RETRIES = 3;

// Mirrors t3_claim_guard in packages/ssh/src/tunnel.ts: keep the guard inode
// in place and hold fd 9 open until Node closes stdin (or exits).
const LAUNCH_LOCK_GUARD_SCRIPT = `
exec 9>>"$1" || exit 12
if command -v flock >/dev/null 2>&1; then
  flock -n 9 || exit 10
elif command -v perl >/dev/null 2>&1; then
  perl -MFcntl=:flock -e 'flock(STDOUT, LOCK_EX | LOCK_NB) or do {
    exit 10 if $!{EWOULDBLOCK};
    die "$!\\n";
  }' >&9 || exit $?
else
  exit 11
fi
printf 'locked\\n'
IFS= read -r _ || true
`;

type LaunchLockGuard = {
  readonly status: "guarded" | "unguarded" | "busy";
  readonly release: Effect.Effect<void>;
};

const acquireLaunchLockGuard = (guardPath: string): Effect.Effect<LaunchLockGuard> =>
  Effect.callback<LaunchLockGuard>((resume) => {
    const child = NodeChildProcess.spawn("sh", ["-c", LAUNCH_LOCK_GUARD_SCRIPT, "_", guardPath], {
      stdio: ["pipe", "pipe", "ignore"],
    });
    child.stdin.on("error", () => {});
    let settled = false;
    let output = "";
    const finish = (guard: LaunchLockGuard) => {
      if (settled) return;
      settled = true;
      resume(Effect.succeed(guard));
    };
    const release = Effect.callback<void>((resume) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resume(Effect.void);
        return;
      }
      child.once("close", () => resume(Effect.void));
      child.stdin.end();
    }).pipe(
      Effect.timeoutOrElse({
        duration: Duration.seconds(1),
        orElse: () =>
          Effect.sync(() => {
            child.kill("SIGKILL");
          }),
      }),
    );
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      output += chunk;
      if (output.includes("locked\n")) {
        finish({ status: "guarded", release });
      }
    });
    child.once("error", () => {
      finish({ status: "unguarded", release: Effect.void });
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
        child.stdin.end();
        child.kill("SIGKILL");
      }
    });
  });

const parseLockPid = (contents: string): number | undefined => {
  const trimmed = contents.trim();
  // Match t3_pid_alive in packages/ssh/src/tunnel.ts: reject empty, leading zeros, and non-digits.
  if (!/^[1-9]\d*$/u.test(trimmed)) return undefined;
  const pid = Number(trimmed);
  return Number.isSafeInteger(pid) ? pid : undefined;
};

const isStaleLockContents = (contents: string, emptyPolls: number): boolean => {
  const trimmed = contents.trim();
  if (trimmed === "") return emptyPolls >= SSH_LAUNCH_LOCK_EMPTY_POLLS;
  const pid = parseLockPid(trimmed);
  return pid === undefined || !isProcessAlive(pid);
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

const removeIfOwned = (fs: FileSystem.FileSystem, filePath: string, expected: string) =>
  fs.readFileString(filePath).pipe(
    Effect.flatMap((contents) => (contents === expected ? fs.remove(filePath) : Effect.void)),
    Effect.ignore,
  );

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
  return { _tag: "content" as const, value: raw.success };
});

const isReleasing = (fs: FileSystem.FileSystem, lockPath: string, owner: string) =>
  /^\d+$/u.test(owner)
    ? fs.exists(`${lockPath}.releasing.${owner}`).pipe(Effect.orElseSucceed(() => true))
    : Effect.succeed(false);

const acquireLaunchLock = Effect.fn("DesktopHomeOwner.acquireLaunchLock")(function* (
  lockPath: string,
  lockContents: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const guardPath = `${lockPath}.guard`;
  const breakPath = `${lockPath}.break`;
  const deadline = (yield* Clock.currentTimeMillis) + Duration.toMillis(SSH_LAUNCH_LOCK_WAIT);
  let emptyLockPolls = 0;
  let emptyBreakPolls = 0;
  let immediateRetries = 0;

  const tryRecoverUnderBreak = (guarded: boolean) =>
    Effect.acquireUseRelease(
      createExclusive(fs, breakPath, lockContents),
      (breakState) =>
        Effect.gen(function* () {
          if (breakState === "error") return "wait" as const;
          if (breakState === "exists") {
            const existingBreak = yield* readLaunchLockFile(fs, breakPath);
            if (existingBreak._tag === "missing") {
              emptyBreakPolls = 0;
              return "retry" as const;
            }
            if (existingBreak._tag !== "content") return "wait" as const;
            emptyBreakPolls = existingBreak.value.trim() === "" ? emptyBreakPolls + 1 : 0;
            if (!isStaleLockContents(existingBreak.value, emptyBreakPolls)) {
              return "wait" as const;
            }
            // Older launchers serialize stale removal only on .break; leave an
            // abandoned marker in place and require the flock guard to proceed.
            if (!guarded) return "wait" as const;
          } else {
            emptyBreakPolls = 0;
          }

          const current = yield* readLaunchLockFile(fs, lockPath);
          if (current._tag === "missing") {
            emptyLockPolls = 0;
            return "retry" as const;
          }
          if (current._tag !== "content") return "wait" as const;
          const owner = current.value.trim();
          if (owner !== "") emptyLockPolls = 0;
          if (!isStaleLockContents(current.value, emptyLockPolls)) return "wait" as const;
          if (yield* isReleasing(fs, lockPath, owner)) return "wait" as const;

          const confirmed = yield* readLaunchLockFile(fs, lockPath);
          if (confirmed._tag === "missing") {
            emptyLockPolls = 0;
            return "retry" as const;
          }
          if (confirmed._tag !== "content" || confirmed.value !== current.value) {
            return "retry" as const;
          }
          const removed = yield* fs.remove(lockPath).pipe(Effect.result);
          if (Result.isFailure(removed) && removed.failure.reason._tag !== "NotFound") {
            return "wait" as const;
          }
          const reclaimed = yield* createExclusive(fs, lockPath, lockContents);
          if (reclaimed === "created") return "acquired" as const;
          return reclaimed === "exists" ? ("retry" as const) : ("wait" as const);
        }),
      (breakState) =>
        breakState === "created" ? removeIfOwned(fs, breakPath, lockContents) : Effect.void,
    );

  while (true) {
    const createResult = yield* createExclusive(fs, lockPath, lockContents);
    if (createResult === "created") return true;

    let outcome: "retry" | "wait" = "wait";
    if (createResult === "exists") {
      // Fast check without spawning the guard process while a live owner holds the lock.
      const observed = yield* readLaunchLockFile(fs, lockPath);
      if (observed._tag === "missing") {
        emptyLockPolls = 0;
        outcome = "retry";
      } else if (observed._tag === "content") {
        const owner = observed.value.trim();
        emptyLockPolls = owner === "" ? emptyLockPolls + 1 : 0;
        if (
          isStaleLockContents(observed.value, emptyLockPolls) &&
          !(yield* isReleasing(fs, lockPath, owner))
        ) {
          const recovered = yield* Effect.acquireUseRelease(
            acquireLaunchLockGuard(guardPath),
            (guard) =>
              guard.status === "busy"
                ? Effect.succeed<"acquired" | "retry" | "wait">("wait")
                : tryRecoverUnderBreak(guard.status === "guarded"),
            (guard) => guard.release,
          );
          if (recovered === "acquired") return true;
          outcome = recovered;
        }
      }
    }

    const remaining = deadline - (yield* Clock.currentTimeMillis);
    if (remaining <= 0) return false;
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

    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { baseDir } = yield* DesktopEnvironment.DesktopEnvironment;
    const lockPath = path.join(baseDir, "ssh-launch", ".launch.lock");
    const lockContents = `${process.pid}\n`;
    const releaseLock = removeIfOwned(fs, lockPath, lockContents);
    const locked = yield* acquireLaunchLock(lockPath, lockContents);
    if (!locked) return false;
    yield* Effect.addFinalizer(() => releaseLock);
    // A launch that held the lock may have replaced that server.
    if (Option.getOrUndefined(yield* readLiveHomeOwner())?.pid !== owner.value.pid) {
      yield* releaseLock;
      return false;
    }

    yield* Effect.logInfo("stopping a server launched over SSH to use this T3 home", owner.value);
    yield* Effect.try({
      try: () => process.kill(owner.value.pid, "SIGTERM"),
      catch: () => undefined,
    }).pipe(Effect.ignore);
    if (!(yield* awaitHomeOwnershipRelease())) {
      yield* releaseLock;
      return false;
    }
    yield* Effect.gen(function* () {
      while (!(yield* isHomeOwnershipLocked())) {
        yield* Effect.sleep(HOME_OWNERSHIP_RELEASE_POLL_INTERVAL);
      }
    }).pipe(
      Effect.timeoutOption(SSH_LAUNCH_LOCK_HOLD),
      Effect.ensuring(releaseLock),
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
