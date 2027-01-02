// oxlint-disable effecttsgo/node-builtin-import -- Spawns a real process that holds the ownership lock.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopHomeOwner from "./DesktopHomeOwner.ts";

const withTempHome = <A, E>(
  run: (
    userdata: string,
  ) => Effect.Effect<
    A,
    E,
    DesktopEnvironment.DesktopEnvironment | FileSystem.FileSystem | Path.Path
  >,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-desktop-home-owner-" });
    yield* fs.makeDirectory(`${home}/userdata`, { recursive: true });
    return yield* run(`${home}/userdata`).pipe(
      Effect.provide(
        DesktopEnvironment.layer({
          dirname: "/repo/apps/desktop/src",
          homeDirectory: home,
          platform: "linux",
          processArch: "x64",
          appVersion: "0.0.0",
          appPath: "/repo",
          isPackaged: true,
          resourcesPath: "/missing/resources",
          runningUnderArm64Translation: false,
        }).pipe(
          Layer.provide(
            Layer.mergeAll(NodeServices.layer, DesktopConfig.layerTest({ T3CODE_HOME: home })),
          ),
        ),
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer));

describe("DesktopHomeOwner.awaitHomeOwnershipRelease", () => {
  it.effect("waits for a shutting-down owner to release the lock, then gives up", () =>
    withTempHome((userdata) =>
      Effect.gen(function* () {
        assert.isTrue(yield* DesktopHomeOwner.awaitHomeOwnershipRelease());

        const lock = new NodeSqlite.DatabaseSync(`${userdata}/server-owner.sqlite`);
        lock.exec("BEGIN EXCLUSIVE;");
        const released = yield* Effect.forkChild(DesktopHomeOwner.awaitHomeOwnershipRelease());
        yield* TestClock.adjust("5 seconds");
        lock.close();
        yield* TestClock.adjust("1 second");
        assert.isTrue(yield* Fiber.join(released));

        const held = new NodeSqlite.DatabaseSync(`${userdata}/server-owner.sqlite`);
        held.exec("BEGIN EXCLUSIVE;");
        const owned = yield* Effect.forkChild(DesktopHomeOwner.awaitHomeOwnershipRelease());
        yield* TestClock.adjust("1 minute");
        assert.isFalse(yield* Fiber.join(owned));
        held.close();
      }),
    ),
  );
});

describe("DesktopHomeOwner.awaitLiveHomeOwner", () => {
  it.effect("finds a background service that records itself 11 seconds after taking the lock", () =>
    withTempHome((userdata) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const lock = new NodeSqlite.DatabaseSync(`${userdata}/server-owner.sqlite`);
        yield* Effect.addFinalizer(() => Effect.sync(() => lock.close()));
        lock.exec("BEGIN EXCLUSIVE;");
        let runtimeState = "";
        const found = yield* Effect.forkChild(
          DesktopHomeOwner.awaitLiveHomeOwner().pipe(
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              readFileString: () => Effect.sync(() => runtimeState),
            }),
          ),
        );
        yield* TestClock.adjust("11 seconds");
        runtimeState = JSON.stringify({ pid: process.pid, port: 3773, serviceManaged: true });
        yield* TestClock.adjust("5 seconds");
        assert.isTrue(Option.isSome(yield* Fiber.join(found)));
      }).pipe(Effect.scoped),
    ),
  );
});

// A process holding the ownership lock with the command line the SSH launch script starts.
const spawnSshLaunchedOwner = (userdata: string) =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      const child = NodeChildProcess.spawn(
        process.execPath,
        [
          "-e",
          `const db = new (require("node:sqlite").DatabaseSync)(${JSON.stringify(`${userdata}/server-owner.sqlite`)}); db.exec("BEGIN EXCLUSIVE"); console.log("held"); setInterval(() => {}, 1000);`,
          "serve",
          "--host",
          "127.0.0.1",
          "--port",
          "3999",
        ],
        { stdio: ["ignore", "pipe", "inherit"] },
      );
      await new Promise((resolve) => child.stdout.once("data", resolve));
      return child;
    }),
    (child) => Effect.sync(() => child.kill("SIGKILL")),
  );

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

const writeLockWithOwner = (
  filePath: string,
  pid: string,
  machineId: string,
  inoOverride?: bigint,
) => {
  NodeFS.writeFileSync(filePath, `${pid}\n`);
  const ino = inoOverride ?? NodeFS.statSync(filePath, { bigint: true }).ino;
  NodeFS.writeFileSync(`${filePath}.owner`, `${pid} ${machineId} ${ino.toString()}\n`);
};

const hasLocalMachineId = localMachineId() !== undefined;

const prependPath = (dir: string): string => {
  const originalPath = process.env.PATH ?? "";
  process.env.PATH = `${dir}:${originalPath}`;
  return originalPath;
};

const restorePath = (originalPath: string): void => {
  process.env.PATH = originalPath;
};

const withPrependedPath = (dir: string) =>
  Effect.acquireRelease(
    Effect.sync(() => prependPath(dir)),
    (originalPath) => Effect.sync(() => restorePath(originalPath)),
  );

const waitForFifoEof = (fifoPath: string) =>
  Effect.callback<void>((resume) => {
    const stream = NodeFS.createReadStream(fifoPath, { autoClose: true });
    stream.once("end", () => resume(Effect.void));
    stream.once("close", () => resume(Effect.void));
    stream.once("error", () => resume(Effect.void));
    stream.resume();
    return Effect.sync(() => stream.destroy());
  });

const isPidRunning = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    const stat = NodeFS.readFileSync(`/proc/${pid}/stat`, "utf8");
    const closeParen = stat.lastIndexOf(")");
    const state = closeParen >= 0 ? stat[closeParen + 2] : undefined;
    return state !== "Z" && state !== "X";
  } catch {
    return false;
  }
};

const forceKillPid = (pid: number): void => {
  try {
    process.kill(pid, "SIGKILL");
  } catch {}
};

describe("DesktopHomeOwner.reclaimHomeFromSshServer", () => {
  it.live("stops only a same-or-older server launched over SSH and holds the launch lock", () =>
    withTempHome((userdata) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const home = userdata.slice(0, -"/userdata".length);
        const owner = yield* spawnSshLaunchedOwner(userdata);
        const writeRuntime = (serverVersion: string) =>
          fs.writeFileString(
            `${userdata}/server-runtime.json`,
            JSON.stringify({ version: 1, pid: owner.pid, port: 3999, serverVersion }),
          );
        yield* writeRuntime("0.0.0");
        assert.isFalse(yield* DesktopHomeOwner.reclaimHomeFromSshServer());

        yield* fs.makeDirectory(`${home}/ssh-launch/key`, { recursive: true });
        yield* fs.writeFileString(`${home}/ssh-launch/key/managed`, "managed\n");
        yield* fs.writeFileString(`${home}/ssh-launch/key/pid`, `${owner.pid}\n`);
        yield* writeRuntime("0.0.1");
        assert.isFalse(yield* DesktopHomeOwner.reclaimHomeFromSshServer());
        assert.isNull(owner.exitCode ?? owner.signalCode);

        yield* writeRuntime("0.0.0");
        const launchLock = `${home}/ssh-launch/.launch.lock`;
        const lockRemoved = yield* Deferred.make<void>();
        const reclaimed = yield* DesktopHomeOwner.reclaimHomeFromSshServer().pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            remove: (path, options) =>
              fs
                .remove(path, options)
                .pipe(
                  Effect.tap(() =>
                    path === launchLock ? Deferred.succeed(lockRemoved, undefined) : Effect.void,
                  ),
                ),
          }),
        );
        assert.isTrue(reclaimed);
        if (owner.signalCode === null) {
          yield* Effect.promise(() => new Promise((resolve) => owner.once("exit", resolve)));
        }
        assert.strictEqual(owner.signalCode, "SIGTERM");
        assert.strictEqual(yield* fs.readFileString(launchLock), `${process.pid}\n`);

        const backend = new NodeSqlite.DatabaseSync(`${userdata}/server-owner.sqlite`);
        backend.exec("BEGIN EXCLUSIVE;");
        yield* Deferred.await(lockRemoved);
        assert.isFalse(yield* fs.exists(launchLock));
        backend.close();
      }).pipe(Effect.scoped),
    ),
  );

  it.live.skipIf(!hasLocalMachineId)(
    "reclaims the home when .launch.lock belongs to a dead PID on this machine",
    () =>
      withTempHome((userdata) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const home = userdata.slice(0, -"/userdata".length);
          const owner = yield* spawnSshLaunchedOwner(userdata);
          const machineId = localMachineId()!;
          yield* fs.writeFileString(
            `${userdata}/server-runtime.json`,
            JSON.stringify({ version: 1, pid: owner.pid, port: 3999, serverVersion: "0.0.0" }),
          );
          yield* fs.makeDirectory(`${home}/ssh-launch/key`, { recursive: true });
          yield* fs.writeFileString(`${home}/ssh-launch/key/managed`, "managed\n");
          yield* fs.writeFileString(`${home}/ssh-launch/key/pid`, `${owner.pid}\n`);
          const launchLock = `${home}/ssh-launch/.launch.lock`;
          const breakLock = `${home}/ssh-launch/.launch.lock.break`;
          writeLockWithOwner(launchLock, "99999999", machineId);

          const reclaimed = yield* DesktopHomeOwner.reclaimHomeFromSshServer();

          assert.isTrue(reclaimed);
          if (owner.signalCode === null) {
            yield* Effect.promise(() => new Promise((resolve) => owner.once("exit", resolve)));
          }
          assert.strictEqual(owner.signalCode, "SIGTERM");
          assert.strictEqual(yield* fs.readFileString(launchLock), `${process.pid}\n`);
          assert.isFalse(yield* fs.exists(breakLock));
        }).pipe(Effect.scoped),
      ),
  );

  it.live.skipIf(!hasLocalMachineId)(
    "reclaims a stale .launch.lock without deleting an abandoned same-machine .launch.lock.break",
    () =>
      withTempHome((userdata) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const home = userdata.slice(0, -"/userdata".length);
          const owner = yield* spawnSshLaunchedOwner(userdata);
          const machineId = localMachineId()!;
          yield* fs.writeFileString(
            `${userdata}/server-runtime.json`,
            JSON.stringify({ version: 1, pid: owner.pid, port: 3999, serverVersion: "0.0.0" }),
          );
          yield* fs.makeDirectory(`${home}/ssh-launch/key`, { recursive: true });
          yield* fs.writeFileString(`${home}/ssh-launch/key/managed`, "managed\n");
          yield* fs.writeFileString(`${home}/ssh-launch/key/pid`, `${owner.pid}\n`);
          const launchLock = `${home}/ssh-launch/.launch.lock`;
          const breakLock = `${home}/ssh-launch/.launch.lock.break`;
          writeLockWithOwner(launchLock, "99999999", machineId);
          writeLockWithOwner(breakLock, "99999998", machineId);

          assert.isTrue(yield* DesktopHomeOwner.reclaimHomeFromSshServer());
          if (owner.signalCode === null) {
            yield* Effect.promise(() => new Promise((resolve) => owner.once("exit", resolve)));
          }
          assert.strictEqual(owner.signalCode, "SIGTERM");
          assert.strictEqual(yield* fs.readFileString(launchLock), `${process.pid}\n`);
          assert.strictEqual(yield* fs.readFileString(breakLock), "99999998\n");
        }).pipe(Effect.scoped),
      ),
  );

  it.live.skipIf(!hasLocalMachineId)(
    "refuses to reclaim unverified or foreign-machine .launch.lock and .launch.lock.break files",
    () =>
      Effect.all(
        [
          // Bare PID lock + break without .owner (e.g. unguarded launcher on another host).
          withTempHome((userdata) =>
            Effect.gen(function* () {
              const fs = yield* FileSystem.FileSystem;
              const home = userdata.slice(0, -"/userdata".length);
              const owner = yield* spawnSshLaunchedOwner(userdata);
              yield* fs.writeFileString(
                `${userdata}/server-runtime.json`,
                JSON.stringify({ version: 1, pid: owner.pid, port: 3999, serverVersion: "0.0.0" }),
              );
              yield* fs.makeDirectory(`${home}/ssh-launch/key`, { recursive: true });
              yield* fs.writeFileString(`${home}/ssh-launch/key/managed`, "managed\n");
              yield* fs.writeFileString(`${home}/ssh-launch/key/pid`, `${owner.pid}\n`);
              const launchLock = `${home}/ssh-launch/.launch.lock`;
              const breakLock = `${home}/ssh-launch/.launch.lock.break`;
              yield* fs.writeFileString(launchLock, "99999999\n");
              yield* fs.writeFileString(breakLock, "99999999\n");
              assert.isFalse(yield* DesktopHomeOwner.reclaimHomeFromSshServer());
              assert.strictEqual(yield* fs.readFileString(launchLock), "99999999\n");
              assert.strictEqual(yield* fs.readFileString(breakLock), "99999999\n");
              assert.isNull(owner.exitCode ?? owner.signalCode);
            }).pipe(Effect.scoped),
          ),
          // Foreign machineId in .owner.
          withTempHome((userdata) =>
            Effect.gen(function* () {
              const fs = yield* FileSystem.FileSystem;
              const home = userdata.slice(0, -"/userdata".length);
              const owner = yield* spawnSshLaunchedOwner(userdata);
              yield* fs.writeFileString(
                `${userdata}/server-runtime.json`,
                JSON.stringify({ version: 1, pid: owner.pid, port: 3999, serverVersion: "0.0.0" }),
              );
              yield* fs.makeDirectory(`${home}/ssh-launch/key`, { recursive: true });
              yield* fs.writeFileString(`${home}/ssh-launch/key/managed`, "managed\n");
              yield* fs.writeFileString(`${home}/ssh-launch/key/pid`, `${owner.pid}\n`);
              const launchLock = `${home}/ssh-launch/.launch.lock`;
              const breakLock = `${home}/ssh-launch/.launch.lock.break`;
              writeLockWithOwner(launchLock, "99999999", "other-boot-pid99999");
              writeLockWithOwner(breakLock, "99999999", "other-boot-pid99999");
              assert.isFalse(yield* DesktopHomeOwner.reclaimHomeFromSshServer());
              assert.strictEqual(yield* fs.readFileString(launchLock), "99999999\n");
              assert.strictEqual(yield* fs.readFileString(breakLock), "99999999\n");
              assert.isNull(owner.exitCode ?? owner.signalCode);
            }).pipe(Effect.scoped),
          ),
          // Mismatched inode (reused PID on a different file).
          withTempHome((userdata) =>
            Effect.gen(function* () {
              const fs = yield* FileSystem.FileSystem;
              const home = userdata.slice(0, -"/userdata".length);
              const owner = yield* spawnSshLaunchedOwner(userdata);
              const machineId = localMachineId()!;
              yield* fs.writeFileString(
                `${userdata}/server-runtime.json`,
                JSON.stringify({ version: 1, pid: owner.pid, port: 3999, serverVersion: "0.0.0" }),
              );
              yield* fs.makeDirectory(`${home}/ssh-launch/key`, { recursive: true });
              yield* fs.writeFileString(`${home}/ssh-launch/key/managed`, "managed\n");
              yield* fs.writeFileString(`${home}/ssh-launch/key/pid`, `${owner.pid}\n`);
              const launchLock = `${home}/ssh-launch/.launch.lock`;
              writeLockWithOwner(launchLock, "99999999", machineId, 0n);
              assert.isFalse(yield* DesktopHomeOwner.reclaimHomeFromSshServer());
              assert.strictEqual(yield* fs.readFileString(launchLock), "99999999\n");
              assert.isNull(owner.exitCode ?? owner.signalCode);
            }).pipe(Effect.scoped),
          ),
        ],
        { concurrency: "unbounded" },
      ),
  );

  it.live.skipIf(!hasLocalMachineId)(
    "fails closed quickly when .launch.lock.guard is a FIFO or symlink",
    () =>
      withTempHome((userdata) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const home = userdata.slice(0, -"/userdata".length);
          const owner = yield* spawnSshLaunchedOwner(userdata);
          const machineId = localMachineId()!;
          yield* fs.writeFileString(
            `${userdata}/server-runtime.json`,
            JSON.stringify({ version: 1, pid: owner.pid, port: 3999, serverVersion: "0.0.0" }),
          );
          yield* fs.makeDirectory(`${home}/ssh-launch/key`, { recursive: true });
          yield* fs.writeFileString(`${home}/ssh-launch/key/managed`, "managed\n");
          yield* fs.writeFileString(`${home}/ssh-launch/key/pid`, `${owner.pid}\n`);
          const launchLock = `${home}/ssh-launch/.launch.lock`;
          const guardPath = `${launchLock}.guard`;
          writeLockWithOwner(launchLock, "99999999", machineId);

          NodeChildProcess.execFileSync("mkfifo", [guardPath]);
          assert.isFalse(yield* DesktopHomeOwner.reclaimHomeFromSshServer());
          assert.strictEqual(yield* fs.readFileString(launchLock), "99999999\n");
          assert.isNull(owner.exitCode ?? owner.signalCode);

          NodeFS.rmSync(guardPath);
          const target = `${home}/ssh-launch/real-guard`;
          NodeFS.writeFileSync(target, "");
          NodeFS.symlinkSync(target, guardPath);
          assert.isFalse(yield* DesktopHomeOwner.reclaimHomeFromSshServer());
          assert.strictEqual(yield* fs.readFileString(launchLock), "99999999\n");
          assert.isNull(owner.exitCode ?? owner.signalCode);
        }).pipe(Effect.scoped),
      ),
  );

  it.live.skipIf(!hasLocalMachineId)(
    "bounds a hanging guard handshake and kills the child process",
    () =>
      withTempHome((userdata) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const home = userdata.slice(0, -"/userdata".length);
          const owner = yield* spawnSshLaunchedOwner(userdata);
          const machineId = localMachineId()!;
          yield* fs.writeFileString(
            `${userdata}/server-runtime.json`,
            JSON.stringify({ version: 1, pid: owner.pid, port: 3999, serverVersion: "0.0.0" }),
          );
          yield* fs.makeDirectory(`${home}/ssh-launch/key`, { recursive: true });
          yield* fs.writeFileString(`${home}/ssh-launch/key/managed`, "managed\n");
          yield* fs.writeFileString(`${home}/ssh-launch/key/pid`, `${owner.pid}\n`);
          const launchLock = `${home}/ssh-launch/.launch.lock`;
          writeLockWithOwner(launchLock, "99999999", machineId);

          const fakeBin = `${home}/fake-bin`;
          const pidFile = `${home}/fake-sh.pid`;
          const aliveFifo = `${home}/fake-sh.alive`;
          NodeFS.mkdirSync(fakeBin, { recursive: true });
          NodeChildProcess.execFileSync("mkfifo", [aliveFifo]);
          NodeFS.writeFileSync(
            `${fakeBin}/sh`,
            `#!/bin/sh\nexec 7>${JSON.stringify(aliveFifo)}\nprintf '%s\\n' "$$" > ${JSON.stringify(pidFile)}\nprintf 'started\\n' >&7\nexec /bin/sleep 60\n`,
            { mode: 0o755 },
          );
          const fifoClosed = yield* Effect.forkChild(waitForFifoEof(aliveFifo));
          yield* withPrependedPath(fakeBin);
          assert.isFalse(yield* DesktopHomeOwner.reclaimHomeFromSshServer());

          assert.strictEqual(yield* fs.readFileString(launchLock), "99999999\n");
          assert.isNull(owner.exitCode ?? owner.signalCode);
          // Closing fd 7 on the FIFO proves the kernel killed the hanging child process.
          yield* Fiber.join(fifoClosed);
          const fakePid = Number(NodeFS.readFileSync(pidFile, "utf8").trim());
          assert.isAbove(fakePid, 0);
          const alive = isPidRunning(fakePid);
          if (alive) forceKillPid(fakePid);
          assert.isFalse(alive);
        }).pipe(Effect.scoped),
      ),
  );

  it.live("waits for a live .launch.lock owner instead of removing its lock", () =>
    withTempHome((userdata) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const home = userdata.slice(0, -"/userdata".length);
        const owner = yield* spawnSshLaunchedOwner(userdata);
        yield* fs.writeFileString(
          `${userdata}/server-runtime.json`,
          JSON.stringify({ version: 1, pid: owner.pid, port: 3999, serverVersion: "0.0.0" }),
        );
        yield* fs.makeDirectory(`${home}/ssh-launch/key`, { recursive: true });
        yield* fs.writeFileString(`${home}/ssh-launch/key/managed`, "managed\n");
        yield* fs.writeFileString(`${home}/ssh-launch/key/pid`, `${owner.pid}\n`);
        const launchLock = `${home}/ssh-launch/.launch.lock`;
        const holder = yield* Effect.acquireRelease(
          Effect.sync(() =>
            NodeChildProcess.spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
              stdio: "ignore",
            }),
          ),
          (child) => Effect.sync(() => child.kill("SIGKILL")),
        );
        yield* fs.writeFileString(launchLock, `${holder.pid}\n`);

        let liveReads = 0;
        let removedWhileLive = false;
        const reclaimed = yield* DesktopHomeOwner.reclaimHomeFromSshServer().pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            readFileString: (target, encoding) =>
              fs.readFileString(target, encoding).pipe(
                Effect.tap((contents) => {
                  if (target === launchLock && contents === `${holder.pid}\n`) {
                    liveReads += 1;
                    if (liveReads === 3) {
                      return fs.remove(launchLock);
                    }
                  }
                  return Effect.void;
                }),
              ),
            remove: (target, options) => {
              if (target === launchLock && liveReads < 3) {
                removedWhileLive = true;
              }
              return fs.remove(target, options);
            },
          }),
        );
        assert.isTrue(reclaimed);
        assert.isFalse(removedWhileLive);
        assert.strictEqual(liveReads, 3);
        if (owner.signalCode === null) {
          yield* Effect.promise(() => new Promise((resolve) => owner.once("exit", resolve)));
        }
        assert.strictEqual(owner.signalCode, "SIGTERM");
      }).pipe(Effect.scoped),
    ),
  );

  it.live.skipIf(!hasLocalMachineId)("waits out a .releasing marker before reclaiming", () =>
    withTempHome((userdata) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const home = userdata.slice(0, -"/userdata".length);
        const owner = yield* spawnSshLaunchedOwner(userdata);
        const machineId = localMachineId()!;
        yield* fs.writeFileString(
          `${userdata}/server-runtime.json`,
          JSON.stringify({ version: 1, pid: owner.pid, port: 3999, serverVersion: "0.0.0" }),
        );
        yield* fs.makeDirectory(`${home}/ssh-launch/key`, { recursive: true });
        yield* fs.writeFileString(`${home}/ssh-launch/key/managed`, "managed\n");
        yield* fs.writeFileString(`${home}/ssh-launch/key/pid`, `${owner.pid}\n`);
        const launchLock = `${home}/ssh-launch/.launch.lock`;
        const releasingMarker = `${launchLock}.releasing.99999999`;
        writeLockWithOwner(launchLock, "99999999", machineId);
        yield* fs.writeFileString(releasingMarker, "");

        let releasingChecks = 0;
        let removedWhileReleasing = false;
        const reclaimedAfterRelease = yield* DesktopHomeOwner.reclaimHomeFromSshServer().pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            exists: (target) =>
              target === releasingMarker
                ? Effect.gen(function* () {
                    releasingChecks += 1;
                    if (releasingChecks === 3) {
                      yield* fs.remove(releasingMarker);
                    }
                    return yield* fs.exists(target);
                  })
                : fs.exists(target),
            remove: (target, options) => {
              if (target === launchLock && releasingChecks < 3) {
                removedWhileReleasing = true;
              }
              return fs.remove(target, options);
            },
          }),
        );
        assert.isTrue(reclaimedAfterRelease);
        assert.isFalse(removedWhileReleasing);
        assert.isAtLeast(releasingChecks, 3);
        if (owner.signalCode === null) {
          yield* Effect.promise(() => new Promise((resolve) => owner.once("exit", resolve)));
        }
        assert.strictEqual(owner.signalCode, "SIGTERM");
      }).pipe(Effect.scoped),
    ),
  );

  it.live.skipIf(!hasLocalMachineId)(
    "fails closed on an empty .launch.lock without an owner record",
    () =>
      withTempHome((userdata) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const home = userdata.slice(0, -"/userdata".length);
          const owner = yield* spawnSshLaunchedOwner(userdata);
          yield* fs.writeFileString(
            `${userdata}/server-runtime.json`,
            JSON.stringify({ version: 1, pid: owner.pid, port: 3999, serverVersion: "0.0.0" }),
          );
          yield* fs.makeDirectory(`${home}/ssh-launch/key`, { recursive: true });
          yield* fs.writeFileString(`${home}/ssh-launch/key/managed`, "managed\n");
          yield* fs.writeFileString(`${home}/ssh-launch/key/pid`, `${owner.pid}\n`);
          const launchLock = `${home}/ssh-launch/.launch.lock`;
          yield* fs.writeFileString(launchLock, "");

          assert.isFalse(yield* DesktopHomeOwner.reclaimHomeFromSshServer());
          assert.strictEqual(yield* fs.readFileString(launchLock), "");
          assert.isNull(owner.exitCode ?? owner.signalCode);
        }).pipe(Effect.scoped),
      ),
  );
});

describe("DesktopHomeOwner.awaitHomeAvailable", () => {
  it.live("reclaims a server launched over SSH that records itself while startup waits", () =>
    withTempHome((userdata) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const home = userdata.slice(0, -"/userdata".length);
        const runtimePath = `${userdata}/server-runtime.json`;
        const owner = yield* spawnSshLaunchedOwner(userdata);
        yield* fs.makeDirectory(`${home}/ssh-launch/key`, { recursive: true });
        yield* fs.writeFileString(`${home}/ssh-launch/key/managed`, "managed\n");
        yield* fs.writeFileString(`${home}/ssh-launch/key/pid`, `${owner.pid}\n`);
        const runtime = JSON.stringify({
          version: 1,
          pid: owner.pid,
          port: 3999,
          serverVersion: "0.0.0",
        });

        // The server writes its runtime metadata only after the first reclaim attempt found none.
        const available = yield* DesktopHomeOwner.awaitHomeAvailable().pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            readFileString: (file, encoding) =>
              fs
                .readFileString(file, encoding)
                .pipe(
                  Effect.tapError(() =>
                    file === runtimePath ? fs.writeFileString(runtimePath, runtime) : Effect.void,
                  ),
                ),
          }),
        );
        assert.isTrue(available);
        if (owner.signalCode === null) {
          yield* Effect.promise(() => new Promise((resolve) => owner.once("exit", resolve)));
        }
        assert.strictEqual(owner.signalCode, "SIGTERM");
      }).pipe(Effect.scoped),
    ),
  );
});

describe("DesktopHomeOwner.homeOwnedMessage", () => {
  it("gives a background service owner a stop command that names the T3 home", () => {
    const message = DesktopHomeOwner.homeOwnedMessage(
      Option.some({ pid: 24684, port: 3773, serviceManaged: true, serverVersion: "0.1.16" }),
      "C:\\Users\\me\\.t3",
    );
    assert.match(message, /t3 service uninstall --base-dir \S+/);
    assert.include(message, 't3 service uninstall --base-dir "C:\\Users\\me\\.t3"');
  });

  it("names a known home when no owner is recorded, and stays generic when the home is unknown", () => {
    assert.include(
      DesktopHomeOwner.unknownHomeOwnerMessage("/home/me/.t3"),
      '`--base-dir "/home/me/.t3"`',
    );
    assert.notInclude(DesktopHomeOwner.unknownHomeOwnerMessage(null), '--base-dir "');
  });
});
