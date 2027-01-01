// oxlint-disable effecttsgo/node-builtin-import -- This adapter test binds a real local socket or Windows named pipe and verifies its cleanup.
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  DesktopAppActivationRequest,
  DesktopAppActivationResponse,
} from "@t3tools/contracts/desktopAppActivation";
import { resolveDesktopAppControlAddress } from "@t3tools/shared/desktopAppControl";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Queue from "effect/Queue";
import { afterEach, describe, expect } from "vite-plus/test";
import { ElectronWindow } from "../electron/ElectronWindow.ts";
import { DesktopWindow } from "../window/DesktopWindow.ts";
import { DesktopEnvironment } from "./DesktopEnvironment.ts";
import { make, startDesktopAppControlServer } from "./DesktopAppActivation.ts";

const openServers: Array<{ close: () => Promise<void> }> = [];

afterEach(async () => {
  await Promise.all(openServers.splice(0).map((server) => server.close()));
});

function makeTarget(stateDir: string, platform: NodeJS.Platform, userId: number | undefined) {
  return resolveDesktopAppControlAddress({
    stateDir,
    platform,
    tempDir: NodeOS.tmpdir(),
    userId,
    joinPath: NodePath.join,
  });
}

function request(requestId: string, platform: NodeJS.Platform): DesktopAppActivationRequest {
  return {
    version: 1,
    requestId,
    type: "open-workspace",
    workspaceRoot: NodePath.join(NodeOS.tmpdir(), "project"),
    platform: platform === "win32" ? "win32" : platform === "darwin" ? "darwin" : "linux",
  };
}

function startOkServer(
  target: ReturnType<typeof makeTarget>,
  userId: number | undefined,
  platform: NodeJS.Platform,
) {
  return startDesktopAppControlServer({
    ...target,
    platform,
    userId,
    handle: async (input) => ({
      version: 1,
      requestId: input.requestId,
      ok: true,
      projectId: ProjectId.make("project-1"),
      threadId: ThreadId.make("thread-1"),
    }),
    cancel: () => undefined,
    onReclaimError: () => undefined,
  }).then((server) => {
    openServers.push(server);
    return server;
  });
}

function exchange(address: string, payload: DesktopAppActivationRequest) {
  return new Promise<DesktopAppActivationResponse>((resolve, reject) => {
    const socket = NodeNet.createConnection(address);
    socket.setEncoding("utf8");
    let buffer = "";
    socket.once("error", reject);
    socket.once("connect", () => socket.write(`${JSON.stringify(payload)}\n`));
    socket.on("data", (chunk) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline === -1) return;
      socket.destroy();
      resolve(JSON.parse(buffer.slice(0, newline)) as DesktopAppActivationResponse);
    });
  });
}

describe("desktop app control server", () => {
  it.effect("keeps in-flight activations alive and queues new requests across reload", () =>
    Effect.gen(function* () {
      const platform = yield* HostProcess.Platform;
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped();
      const { address } = makeTarget(stateDir, platform, yield* HostProcess.UserId);
      const activated = yield* Queue.unbounded<void>();
      const sent: string[] = [];
      const webContents = Object.assign(new NodeEvents.EventEmitter(), {
        isDestroyed: () => false,
        send: (_channel: string, input: DesktopAppActivationRequest) => sent.push(input.requestId),
      });
      const window = { webContents } as unknown as Electron.BrowserWindow;
      const activation = yield* make.pipe(
        Effect.provideService(DesktopEnvironment, {
          stateDir,
          platform,
        } as DesktopEnvironment["Service"]),
        Effect.provideService(DesktopWindow, {
          activate: Queue.offer(activated, undefined).pipe(Effect.asVoid),
        } as unknown as DesktopWindow["Service"]),
        Effect.provideService(ElectronWindow, {
          main: Effect.succeedSome(window),
        } as ElectronWindow["Service"]),
      );
      yield* activation.start;
      yield* activation.setRendererReady(true);

      const open = Effect.fnUntraced(function* (id: string) {
        const result = yield* Effect.forkChild(
          Effect.promise(() => exchange(address, request(id, platform))),
        );
        yield* Queue.take(activated);
        return result;
      });
      const complete = (requestId: string) =>
        activation.complete({
          version: 1,
          requestId,
          ok: true,
          projectId: ProjectId.make("project-1"),
          threadId: ThreadId.make("thread-1"),
        });
      const startNavigation = () =>
        webContents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });

      const first = yield* open("first");
      expect(sent).toEqual(["first"]);
      startNavigation();
      yield* complete("first");
      expect(yield* Fiber.join(first)).toMatchObject({ ok: true });

      const second = yield* open("second");
      expect(sent).toEqual(["first"]);
      webContents.emit("did-stop-loading");
      expect(sent).toEqual(["first", "second"]);
      yield* complete("second");
      expect(yield* Fiber.join(second)).toMatchObject({ ok: true });

      for (const id of ["reload", "failed-reload"]) {
        startNavigation();
        const pending = yield* open(id);
        if (id === "reload") webContents.emit("did-navigate");
        else webContents.emit("did-fail-load", {}, -2, "ERR_FAILED", "", true);
        webContents.emit("did-stop-loading");
        expect(sent).not.toContain(id);
        yield* activation.setRendererReady(true);
        expect(sent.at(-1)).toBe(id);
        yield* complete(id);
        expect(yield* Fiber.join(pending)).toMatchObject({ ok: true });
      }

      const dispatched = yield* open("dispatched");
      webContents.emit("did-navigate");
      expect(yield* Fiber.join(dispatched)).toMatchObject({ code: "renderer-unavailable" });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps a newer app's socket when an older app on the same state dir quits", () =>
    Effect.gen(function* () {
      const platform = yield* HostProcess.Platform;
      const userId = yield* HostProcess.UserId;
      if (platform === "win32") return;
      yield* Effect.promise(async () => {
        const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-app-takeover-test-"));
        const target = makeTarget(NodePath.join(root, "userdata"), platform, userId);
        const older = await startOkServer(target, userId, platform);
        await startOkServer(target, userId, platform);

        await older.close();

        await expect(
          exchange(target.address, request("after-quit", platform)),
        ).resolves.toMatchObject({ ok: true, requestId: "after-quit" });
        await NodeFSP.rm(root, { recursive: true, force: true });
      });
    }),
  );

  it.effect("reclaims the socket after another app that replaced the directory quits", () =>
    Effect.gen(function* () {
      const platform = yield* HostProcess.Platform;
      // Windows uses a named pipe and macOS polls instead of watching.
      if (platform === "win32" || platform === "darwin") return;
      yield* Effect.promise(async () => {
        const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-app-watch-test-"));
        const target = makeTarget(NodePath.join(root, "userdata"), platform, undefined);
        const directory = target.directory!;
        const socketName = NodePath.basename(target.address);
        const replacement = NodePath.join(root, "replacement");
        const server = await startOkServer(target, undefined, platform);
        try {
          // Stands in for the other app's socket; only its presence matters.
          await NodeFSP.mkdir(replacement);
          await NodeFSP.writeFile(NodePath.join(replacement, socketName), "");

          // Registered after the server's watch, so the server has seen the event once this resolves.
          const replaced = new Promise<void>((resolve) => {
            const watch = NodeFS.watch(directory, () => {
              watch.close();
              resolve();
            });
          });
          // Swap synchronously so the server never sees the directory missing.
          NodeFS.renameSync(directory, NodePath.join(root, "replaced"));
          NodeFS.renameSync(replacement, directory);
          await replaced;
          await server.reclaim();

          const reclaimed = new Promise<void>((resolve) => {
            const watch = NodeFS.watch(directory, () => {
              if (!NodeFS.existsSync(target.address)) return;
              watch.close();
              resolve();
            });
          });
          NodeFS.unlinkSync(target.address);
          await reclaimed;

          await expect(
            exchange(target.address, request("after-directory-replace", platform)),
          ).resolves.toMatchObject({ ok: true });
        } finally {
          await server.close();
          await NodeFSP.rm(root, { recursive: true, force: true });
          await NodeFSP.rm(directory, { recursive: true, force: true });
        }
      });
    }),
  );
});
