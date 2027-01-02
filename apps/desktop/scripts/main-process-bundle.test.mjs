import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeVM from "node:vm";
import * as NodeURL from "node:url";
import { build } from "vite-plus/pack";
import { assert, it } from "vite-plus/test";

import desktopConfig from "../vite.config.ts";

it("keeps lazy Linux imports and worker bundles from executing desktop startup twice", async () => {
  const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-desktop-bundle-"));
  try {
    const workerEntries = [
      "src/app/DesktopWaylandOutputWorker.ts",
      "src/backend/DesktopBackendRecoveryWorker.ts",
      "src/electron/WindowsForegroundFocusWorker.ts",
      "src/snapShot/GlobalShiftShortcutWorker.ts",
      "src/snapShot/RegionSnapShotWorker.ts",
      "src/snapShot/SnapShotAccessibilityWorker.ts",
    ];
    await Promise.all([
      NodeFSP.mkdir(NodePath.join(directory, "src/app"), { recursive: true }),
      NodeFSP.mkdir(NodePath.join(directory, "src/backend"), { recursive: true }),
      NodeFSP.mkdir(NodePath.join(directory, "src/electron"), { recursive: true }),
      NodeFSP.mkdir(NodePath.join(directory, "src/snapShot"), { recursive: true }),
    ]);
    await Promise.all([
      NodeFSP.writeFile(
        NodePath.join(directory, "src/main.ts"),
        `import { shared } from "./shared.ts";
process.emit("startup", shared.value);
void import("./linux.ts").then(({ result }) => process.emit("ready", result));`,
      ),
      NodeFSP.writeFile(
        NodePath.join(directory, "src/shared.ts"),
        "export const shared = { value: 42 };",
      ),
      NodeFSP.writeFile(
        NodePath.join(directory, "src/linux.ts"),
        'import { shared } from "./shared.ts"; export const result = shared.value + 1;',
      ),
      ...workerEntries.map((entry) =>
        NodeFSP.writeFile(
          NodePath.join(directory, entry),
          'import { shared } from "../shared.ts"; process.emit("worker", shared.value);',
        ),
      ),
    ]);
    assert.ok(Array.isArray(desktopConfig.pack));
    const fixtureEntries = new Set(["src/main.ts", ...workerEntries]);
    for (const packConfig of desktopConfig.pack) {
      if (!Array.isArray(packConfig.entry)) continue;
      if (!packConfig.entry.some((entry) => fixtureEntries.has(entry))) continue;
      await build({
        ...packConfig,
        config: false,
        cwd: directory,
        tsconfig: false,
        sourcemap: false,
        onSuccess: undefined,
        logLevel: "silent",
      });
    }

    const outputDirectory = NodePath.join(directory, "dist-electron");
    const filenames = (await NodeFSP.readdir(outputDirectory, { recursive: true })).filter(
      (filename) => filename.endsWith(".cjs"),
    );
    const sources = new Map(
      await Promise.all(
        filenames.map(async (filename) => {
          const path = NodePath.join(outputDirectory, filename);
          return [path, await NodeFSP.readFile(path, "utf8")];
        }),
      ),
    );
    const modules = new Map();
    const startups = [];
    const workers = [];
    const ready = Promise.withResolvers();
    const load = (filename, cacheModule = true) => {
      const cached = modules.get(filename);
      if (cached) return cached.exports;
      const module = { exports: {} };
      if (cacheModule) modules.set(filename, module);
      const source = sources.get(filename);
      assert.ok(source, `Missing bundle: ${filename}`);
      NodeVM.runInNewContext(source, {
        exports: module.exports,
        module,
        require: (specifier) => load(NodePath.resolve(NodePath.dirname(filename), specifier)),
        process: {
          emit: (event, value) => {
            if (event === "startup") startups.push(value);
            if (event === "worker") workers.push(value);
            if (event === "ready") ready.resolve(value);
          },
        },
      });
      return module.exports;
    };

    load(NodePath.join(outputDirectory, "main.cjs"), false);
    assert.equal(await ready.promise, 43);
    assert.deepEqual(startups, [42]);
    for (const entry of workerEntries) {
      load(NodePath.join(outputDirectory, entry.replace(/^src\//, "").replace(/\.ts$/, ".cjs")));
    }
    assert.deepEqual(
      workers,
      workerEntries.map(() => 42),
    );
    assert.deepEqual(startups, [42]);
  } finally {
    await NodeFSP.rm(directory, { recursive: true, force: true });
  }
});

it("loads the emitted packaged boot entry and backend cache preload", async () => {
  const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-desktop-boot-"));
  try {
    const entries = ["src/boot.ts", "src/compileCache.ts"];
    assert.ok(Array.isArray(desktopConfig.pack));
    for (const packConfig of desktopConfig.pack) {
      if (!Array.isArray(packConfig.entry)) continue;
      if (!packConfig.entry.some((entry) => entries.includes(entry))) continue;
      await build({
        ...packConfig,
        entry: packConfig.entry.map((entry) =>
          NodeURL.fileURLToPath(new URL(`../${entry}`, import.meta.url)),
        ),
        outDir: NodePath.join(directory, "dist-electron"),
        config: false,
        cwd: directory,
        tsconfig: false,
        sourcemap: false,
        onSuccess: undefined,
        logLevel: "silent",
      });
    }
    const outputDirectory = NodePath.join(directory, "dist-electron");
    const fixture = `console.log(require('node:module').getCompileCacheDir() ? 'cached' : 'uncached');`;
    await NodeFSP.writeFile(NodePath.join(outputDirectory, "main.cjs"), fixture);
    await NodeFSP.writeFile(
      NodePath.join(outputDirectory, "backend.mjs"),
      `import { getCompileCacheDir } from 'node:module'; console.log(getCompileCacheDir() ? 'cached' : 'uncached');`,
    );
    for (const disabled of [false, true]) {
      for (const args of [
        [NodePath.join(outputDirectory, "boot.cjs")],
        [
          "--require",
          NodePath.join(outputDirectory, "compileCache.cjs"),
          NodePath.join(outputDirectory, "backend.mjs"),
        ],
      ]) {
        const child = NodeChildProcess.spawnSync(process.execPath, args, {
          encoding: "utf8",
          env: {
            ...process.env,
            APPIMAGE: "",
            NODE_COMPILE_CACHE: undefined,
            NODE_DISABLE_COMPILE_CACHE: disabled ? "1" : undefined,
            XDG_CACHE_HOME: directory,
            TMPDIR: directory,
            TEMP: directory,
            TMP: directory,
          },
        });
        assert.equal(child.status, 0, child.stderr);
        assert.equal(child.stdout.trim(), disabled ? "uncached" : "cached");
      }
    }
  } finally {
    await NodeFSP.rm(directory, { recursive: true, force: true });
  }
});

it.runIf(NodeFS.existsSync("/proc/self/task"))(
  "exits and reports when the Wayland display socket accepts without replying or stalls",
  async () => {
    const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-wayland-worker-"));
    const servers = [];
    const children = [];
    const timers = [];
    try {
      const entry = "src/app/DesktopWaylandOutputWorker.ts";
      assert.ok(Array.isArray(desktopConfig.pack));
      const packConfig = desktopConfig.pack.find(
        (config) => Array.isArray(config.entry) && config.entry.includes(entry),
      );
      assert.ok(packConfig);
      await build({
        ...packConfig,
        entry: [NodeURL.fileURLToPath(new URL(`../${entry}`, import.meta.url))],
        outDir: directory,
        config: false,
        cwd: directory,
        tsconfig: false,
        sourcemap: false,
        onSuccess: undefined,
        logLevel: "silent",
      });

      const workerFile = NodePath.join(directory, "DesktopWaylandOutputWorker.cjs");
      const listDone = Buffer.from(Uint32Array.from([3, 12 << 16]).buffer);
      const outputGlobal = Buffer.concat([
        Buffer.from(Uint32Array.from([10]).buffer),
        Buffer.from("wl_output\0"),
      ]);
      const schedule = (fn, delayMs) => {
        const handle = setTimeout(fn, delayMs);
        timers.push(handle);
      };
      const cases = [
        {
          name: "silent",
          respond: () => undefined,
          expectedSignal: "SIGKILL",
          expectedStderr:
            "T3 Code cannot start on Wayland: the display connection failed. Start with --ozone-platform=x11 if an X server is available.",
        },
        {
          name: "partial",
          respond: (connection) => {
            connection.write(Buffer.from("wl_shm"));
          },
          expectedSignal: "SIGKILL",
          expectedStderr:
            "T3 Code cannot start on Wayland: the display connection failed. Start with --ozone-platform=x11 if an X server is available.",
        },
        {
          name: "no-output",
          respond: (connection) => {
            connection.write(listDone);
          },
          expectedSignal: "SIGKILL",
          expectedStderr:
            "T3 Code cannot start on Wayland: no display is connected. Connect one, or start with --ozone-platform=x11 if an X server is available.",
        },
        {
          name: "no-output-then-extra",
          respond: (connection) => {
            connection.write(listDone);
            schedule(() => {
              if (!connection.destroyed) connection.write(Buffer.from("wl_shm"));
            }, 2_000);
            schedule(() => {
              if (!connection.destroyed) connection.write(outputGlobal);
            }, 4_000);
          },
          expectedSignal: "SIGKILL",
          expectedStderr:
            "T3 Code cannot start on Wayland: no display is connected. Connect one, or start with --ozone-platform=x11 if an X server is available.",
        },
        {
          name: "no-output-then-close",
          respond: (connection) => {
            connection.write(listDone);
            schedule(() => {
              if (!connection.destroyed) connection.end();
            }, 2_000);
          },
          expectedSignal: "SIGKILL",
          expectedStderr:
            "T3 Code cannot start on Wayland: the display connection failed. Start with --ozone-platform=x11 if an X server is available.",
          failAfterMs: 4_000,
        },
        {
          name: "output",
          respond: (connection) => {
            connection.write(outputGlobal);
          },
          expectedSignal: null,
          expectedStderr: "",
        },
        {
          name: "stalled-output",
          respond: (connection) => {
            schedule(() => {
              if (!connection.destroyed) connection.write(outputGlobal);
            }, 4_000);
          },
          expectedSignal: null,
          expectedStderr: "",
        },
        {
          name: "late-output-after-list-done",
          respond: (connection) => {
            schedule(() => {
              if (!connection.destroyed) connection.write(listDone);
            }, 2_000);
            schedule(() => {
              if (!connection.destroyed) connection.write(outputGlobal);
            }, 3_500);
          },
          expectedSignal: null,
          expectedStderr: "",
        },
      ];

      await Promise.all(
        cases.map(async ({ name, respond, expectedSignal, expectedStderr, failAfterMs }) => {
          const socketName = `wayland-${name}`;
          const server = NodeNet.createServer((connection) => {
            connection.once("data", () => {
              respond(connection);
            });
          });
          servers.push(server);
          await new Promise((resolve, reject) => {
            server.once("error", reject);
            server.listen(NodePath.join(directory, socketName), resolve);
          });

          const child = NodeChildProcess.spawn(
            process.execPath,
            [
              "-e",
              `const { Worker } = require("node:worker_threads");
               const worker = new Worker(${JSON.stringify(workerFile)}, {
                 workerData: { args: [], canRestart: false },
               });
               worker.on("exit", (code) => {
                 process.exit(code);
               });
               worker.on("error", (error) => {
                 console.error(error);
                 process.exit(2);
               });`,
            ],
            {
              env: {
                ...process.env,
                XDG_RUNTIME_DIR: directory,
                WAYLAND_DISPLAY: socketName,
              },
              stdio: ["ignore", "ignore", "pipe"],
            },
          );
          children.push(child);

          let extended = false;
          const lateTimer =
            failAfterMs !== undefined
              ? setTimeout(() => {
                  extended = true;
                }, failAfterMs)
              : undefined;
          if (lateTimer !== undefined) timers.push(lateTimer);

          let stderr = "";
          child.stderr.on("data", (chunk) => {
            stderr += String(chunk);
          });
          const outcome = await new Promise((resolve) => {
            child.once("close", (code, signal) => {
              if (lateTimer !== undefined) clearTimeout(lateTimer);
              resolve({ code, signal });
            });
          });

          assert.equal(outcome.signal, expectedSignal, `${name} stderr: ${stderr}`);
          if (failAfterMs !== undefined) {
            assert.isFalse(extended, `${name} extended the grace period past ${failAfterMs}ms`);
          }
          if (expectedSignal === null) {
            assert.equal(outcome.code, 0, `${name} stderr: ${stderr}`);
            assert.equal(stderr, expectedStderr);
          } else {
            assert.include(stderr, expectedStderr);
          }
        }),
      );
    } finally {
      for (const timer of timers) clearTimeout(timer);
      for (const child of children) child.kill("SIGKILL");
      for (const server of servers) {
        server.closeAllConnections?.();
        server.close();
      }
      await NodeFSP.rm(directory, { recursive: true, force: true });
    }
  },
);
