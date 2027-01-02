import { it as effectIt } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Sink from "effect/Sink";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import type * as Electron from "electron";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import { beginCopyFile, copyFile } from "../ipc/methods/copyFile.ts";
import { copyContextMenuImage } from "./ContextMenuImage.ts";

const native = vi.hoisted(() => ({
  fetch: vi.fn(),
  sessionFetch: vi.fn(),
  createFromBuffer: vi.fn(),
  write: vi.fn(),
  clipboardWrite: vi.fn(),
  image: { isEmpty: vi.fn(() => false), toPNG: vi.fn(() => Buffer.from("png")) },
}));

vi.mock("electron", () => ({
  net: { fetch: native.fetch },
  nativeImage: { createFromBuffer: native.createFromBuffer },
  clipboard: { write: native.clipboardWrite, has: vi.fn(async () => false), clear: vi.fn() },
  ClipboardItem: class {
    data: unknown;
    constructor(data: unknown) {
      this.data = data;
    }
  },
  BrowserWindow: { getFocusedWindow: vi.fn(() => null) },
  app: {
    once: vi.fn(),
    removeListener: vi.fn(),
    commandLine: { getSwitchValue: vi.fn(() => "") },
  },
}));

const mainFrame = { isDestroyed: vi.fn(() => false) };
const frame = { isDestroyed: vi.fn(() => false) };
const contents = {
  isDestroyed: vi.fn(() => false),
  copyImageAt: vi.fn(),
  executeJavaScriptInIsolatedWorld: vi.fn(),
  mainFrame,
};
const params = {
  x: 12,
  y: 34,
  srcURL: "https://example.com/image.png",
  frame,
};
const sourcePng = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAFklEQVR4nGP4TyFgGDVg1IBRA4aLAQBdePwur/3haQAAAABJRU5ErkJggg==",
  "base64",
);

const copyImage = (overrides: Partial<typeof params> = {}) =>
  copyContextMenuImage(
    contents as unknown as Electron.WebContents,
    { ...params, ...overrides } as unknown as Electron.ContextMenuParams,
    native.write,
  );

beforeEach(() => {
  vi.clearAllMocks();
  contents.isDestroyed.mockReturnValue(false);
  frame.isDestroyed.mockReturnValue(false);
  native.image.isEmpty.mockReturnValue(false);
  native.createFromBuffer.mockReturnValue(native.image);
  native.fetch.mockResolvedValue(new Response(Uint8Array.from(sourcePng)));
  native.sessionFetch.mockResolvedValue(new Response("file bytes"));
  native.write.mockResolvedValue(undefined);
  native.clipboardWrite.mockResolvedValue(undefined);
  contents.executeJavaScriptInIsolatedWorld.mockRejectedValue(
    new Error("Image could not be decoded"),
  );
});

it.each(["https://example.com/image.png", `data:image/png;base64,${sourcePng.toString("base64")}`])(
  "copies an iframe image from %s",
  async (srcURL) => {
    await copyImage({ srcURL });
    if (srcURL.startsWith("https:")) {
      expect(native.fetch).toHaveBeenCalledWith(srcURL, {
        credentials: "omit",
        redirect: "error",
        signal: expect.any(AbortSignal),
      });
    } else {
      expect(native.fetch).not.toHaveBeenCalled();
    }
    expect(contents.copyImageAt).not.toHaveBeenCalled();
    expect(native.createFromBuffer).toHaveBeenCalledWith(sourcePng);
    expect(native.write).toHaveBeenCalledWith(Buffer.from("png"));
  },
);

it.each([["WebP", "UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoBAAEAAUAmJaQAA3AA/vz0AAA="]])(
  "copies %s using Chromium when nativeImage cannot decode it",
  async (_, base64) => {
    native.fetch.mockResolvedValue(new Response(Uint8Array.from(Buffer.from(base64, "base64"))));
    native.image.isEmpty.mockReturnValue(true);
    contents.executeJavaScriptInIsolatedWorld.mockResolvedValue(Uint8Array.from(sourcePng).buffer);
    await copyImage();
    expect(native.write).toHaveBeenCalledWith(sourcePng);
    expect(native.image.toPNG).not.toHaveBeenCalled();
  },
);

it.each(["file:///private/image.png", "https://user:pass@example.com/image.png"])(
  "rejects unsupported or credential-bearing URLs: %s",
  async (srcURL) => {
    await expect(copyImage({ srcURL })).rejects.toThrow("Unsupported image URL");
    expect(native.fetch).not.toHaveBeenCalled();
    expect(native.write).not.toHaveBeenCalled();
  },
);

it("cancels responses whose declared size exceeds the limit", async () => {
  const cancel = vi.fn();
  native.fetch.mockResolvedValue(
    new Response(new ReadableStream({ cancel }), {
      headers: { "content-length": String(32 * 1024 * 1024 + 1) },
    }),
  );
  await expect(copyImage()).rejects.toThrow("size limit");
  expect(cancel).toHaveBeenCalled();
  expect(native.createFromBuffer).not.toHaveBeenCalled();
});

it("rejects large decoded dimensions before image allocation", async () => {
  const oversizedPng = Buffer.from(sourcePng);
  oversizedPng.writeUInt32BE(4096, 16);
  oversizedPng.writeUInt32BE(4096, 20);
  native.fetch.mockResolvedValue(new Response(Uint8Array.from(oversizedPng)));
  await expect(copyImage()).rejects.toThrow("size limit");
  expect(native.createFromBuffer).not.toHaveBeenCalled();
  expect(native.image.toPNG).not.toHaveBeenCalled();
  expect(native.write).not.toHaveBeenCalled();
});

const copyFileEffect = (copyId?: number) => {
  const layers = Layer.mergeAll(
    Layer.mock(ChildProcessSpawner.ChildProcessSpawner, {}),
    FileSystem.layerNoop({
      readFileString: () => Effect.succeed(""),
      makeDirectory: () => Effect.void,
      makeTempDirectory: () => Effect.succeed("/state/copied-files/copy-1"),
      sink: () => Sink.drain,
      remove: () => Effect.void,
      readDirectory: () => Effect.succeed([]),
    }),
    Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
      platform: "linux",
      stateDir: "/state",
      path: {
        join: (...parts: ReadonlyArray<string>) => parts.join("/"),
        toFileUrl: (file: string) => Effect.succeed(new URL(`file://${file}`)),
      },
    } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]),
    Layer.succeed(ElectronWindow.ElectronWindow, {
      main: Effect.succeedSome({ webContents: { session: { fetch: native.sessionFetch } } }),
    } as unknown as ElectronWindow.ElectronWindow["Service"]),
  );
  return copyFile
    .handler({
      environmentId: EnvironmentId.make("env-1"),
      path: "report.txt",
      url: "https://example.com/report.txt",
      name: "report.txt",
      ...(copyId !== undefined ? { copyId } : {}),
    })
    .pipe(
      Effect.provide(layers),
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.Environment, {}),
    );
};

effectIt.effect("a slow iframe Copy Image does not overwrite a later Copy File", () =>
  Effect.gen(function* () {
    const slowResponse = Promise.withResolvers<Response>();
    native.fetch.mockReturnValueOnce(slowResponse.promise);
    const pendingImage = copyImage();
    expect(yield* copyFileEffect()).toBe("copied");
    expect(native.clipboardWrite).toHaveBeenCalledTimes(1);
    slowResponse.resolve(new Response(Uint8Array.from(sourcePng)));
    yield* Effect.promise(() => pendingImage);
    expect(native.write).not.toHaveBeenCalled();
  }),
);

effectIt.effect.each([
  ["iframe", frame],
  ["main frame", mainFrame],
] as const)("a slow Copy File is superseded by a later %s Copy Image", ([, laterFrame]) =>
  Effect.gen(function* () {
    const fetchStarted = Promise.withResolvers<AbortSignal | null | undefined>();
    const slowFile = Promise.withResolvers<Response>();
    native.sessionFetch.mockImplementationOnce((_url: string, init?: RequestInit) => {
      fetchStarted.resolve(init?.signal);
      return slowFile.promise;
    });
    const pendingFile = yield* Effect.forkChild(copyFileEffect());
    const signal = yield* Effect.promise(() => fetchStarted.promise);
    yield* Effect.promise(() => copyImage({ frame: laterFrame }));
    slowFile.resolve(new Response("file bytes"));
    expect(yield* Fiber.join(pendingFile)).toBe("superseded");
    expect(signal?.aborted).toBe(true);
    expect(native.clipboardWrite).not.toHaveBeenCalled();
  }),
);

effectIt.effect(
  "a late Copy File request whose order predates an in-flight iframe Copy Image does not cancel the image",
  () =>
    Effect.gen(function* () {
      const slowResponse = Promise.withResolvers<Response>();
      native.fetch.mockReturnValueOnce(slowResponse.promise);
      const copyId = yield* beginCopyFile.handler();
      const pendingImage = copyImage();
      expect(yield* copyFileEffect(copyId)).toBe("superseded");
      expect(native.sessionFetch).not.toHaveBeenCalled();
      expect(native.clipboardWrite).not.toHaveBeenCalled();
      slowResponse.resolve(new Response(Uint8Array.from(sourcePng)));
      yield* Effect.promise(() => pendingImage);
      expect(native.write).toHaveBeenCalledWith(Buffer.from("png"));
    }),
);

effectIt.effect(
  "a Copy File claimed after an iframe Copy Image started supersedes the image even when invoked later",
  () =>
    Effect.gen(function* () {
      const slowResponse = Promise.withResolvers<Response>();
      native.fetch.mockReturnValueOnce(slowResponse.promise);
      const pendingImage = copyImage();
      const copyId = yield* beginCopyFile.handler();
      expect(yield* copyFileEffect(copyId)).toBe("copied");
      expect(native.clipboardWrite).toHaveBeenCalledTimes(1);
      slowResponse.resolve(new Response(Uint8Array.from(sourcePng)));
      yield* Effect.promise(() => pendingImage);
      expect(native.write).not.toHaveBeenCalled();
    }),
);
