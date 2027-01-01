import { assert, describe, it } from "@effect/vitest";
import * as NodeEvents from "node:events";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as DesktopWindow from "../window/DesktopWindow.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import { WEB_LINK_OPEN_CHANNEL } from "../ipc/channels.ts";
import * as DesktopWebLinks from "./DesktopWebLinks.ts";

const makeWindow = () => {
  const sent: Array<string> = [];
  const revealed: Array<unknown> = [];
  const open = () => {
    const webContents = Object.assign(new NodeEvents.EventEmitter(), {
      isDestroyed: () => false,
      send: (channel: string, url: string) => {
        if (channel === WEB_LINK_OPEN_CHANNEL) sent.push(url);
      },
    });
    return { webContents } as unknown as Electron.BrowserWindow;
  };
  let window = Option.some(open());
  const startNavigation = () => {
    if (Option.isSome(window)) {
      window.value.webContents.emit("did-start-navigation", {
        isMainFrame: true,
        isSameDocument: false,
      });
    }
  };
  const finishNavigation = (result: "canceled" | "loaded" | "failed") => {
    if (Option.isNone(window)) return;
    const { webContents } = window.value;
    if (result === "loaded") webContents.emit("did-navigate");
    if (result === "failed") webContents.emit("did-fail-load", {}, -2, "ERR_FAILED", "", true);
    webContents.emit("did-stop-loading");
  };
  const close = () => {
    const closed = window;
    window = Option.none();
    if (Option.isSome(closed)) closed.value.webContents.emit("destroyed");
  };
  const reopen = () => {
    window = Option.some(open());
  };
  const layer = DesktopWebLinks.layer.pipe(
    Layer.provide(
      Layer.succeed(DesktopWindow.DesktopWindow, {
        activate: Effect.sync(() => void revealed.push(window)),
      } as unknown as DesktopWindow.DesktopWindow["Service"]),
    ),
    Layer.provide(
      Layer.succeed(
        ElectronWindow.ElectronWindow,
        ElectronWindow.ElectronWindow.of({
          main: Effect.sync(() => window),
          currentMainOrFirst: Effect.sync(() => window),
          reveal: (target: Electron.BrowserWindow) => Effect.sync(() => void revealed.push(target)),
        } as unknown as ElectronWindow.ElectronWindow["Service"]),
      ),
    ),
  );
  return { sent, revealed, layer, startNavigation, finishNavigation, close, reopen };
};

describe("DesktopWebLinks", () => {
  it.effect("holds links until the renderer listens, then delivers them in order", () => {
    const { sent, revealed, layer } = makeWindow();
    return Effect.gen(function* () {
      const webLinks = yield* DesktopWebLinks.DesktopWebLinks;
      yield* webLinks.receive("https://example.com/first");
      yield* webLinks.receive("https://example.com/second");
      assert.deepStrictEqual(sent, []);

      yield* webLinks.setRendererReady(true);
      assert.deepStrictEqual(sent, ["https://example.com/first", "https://example.com/second"]);
      assert.strictEqual(revealed.length, 1);

      yield* webLinks.receive("https://example.com/third");
      assert.deepStrictEqual(sent.at(-1), "https://example.com/third");

      yield* webLinks.setRendererReady(false);
      yield* webLinks.receive("https://example.com/fourth");
      assert.strictEqual(sent.length, 3);
      assert.strictEqual(revealed.length, 2);
    }).pipe(Effect.provide(layer));
  });

  it.effect.each(["loaded", "failed"] as const)(
    "resumes links on cancellation and waits for a new listener after a %s page",
    (result) => {
      const { sent, layer, startNavigation, finishNavigation } = makeWindow();
      return Effect.gen(function* () {
        const webLinks = yield* DesktopWebLinks.DesktopWebLinks;
        yield* webLinks.setRendererReady(true);
        startNavigation();
        yield* webLinks.receive("https://example.com/first");
        assert.deepStrictEqual(sent, []);
        finishNavigation("canceled");
        assert.deepStrictEqual(sent, ["https://example.com/first"]);

        startNavigation();
        yield* webLinks.receive("https://example.com/second");
        finishNavigation(result);
        assert.deepStrictEqual(sent, ["https://example.com/first"]);
        yield* webLinks.setRendererReady(true);
        assert.deepStrictEqual(sent, ["https://example.com/first", "https://example.com/second"]);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("asks for a window when a link arrives after the main window closed", () => {
    const { sent, revealed, layer, close, reopen } = makeWindow();
    return Effect.gen(function* () {
      const webLinks = yield* DesktopWebLinks.DesktopWebLinks;
      close();
      yield* webLinks.receive("https://example.com/at-launch");
      assert.strictEqual(revealed.length, 0);

      reopen();
      yield* webLinks.setRendererReady(true);
      assert.deepStrictEqual(sent, ["https://example.com/at-launch"]);
      assert.strictEqual(revealed.length, 1);

      close();
      yield* webLinks.receive("https://example.com/after-close");
      assert.deepStrictEqual(sent, ["https://example.com/at-launch"]);
      assert.strictEqual(revealed.length, 2);

      reopen();
      yield* webLinks.setRendererReady(true);
      assert.deepStrictEqual(sent, [
        "https://example.com/at-launch",
        "https://example.com/after-close",
      ]);
    }).pipe(Effect.provide(layer));
  });
});
