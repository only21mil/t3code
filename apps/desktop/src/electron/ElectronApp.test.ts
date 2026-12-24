import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import { beforeEach, vi } from "vite-plus/test";

const { getSystemLocaleMock, getUserDefaultMock } = vi.hoisted(() => ({
  getSystemLocaleMock: vi.fn(() => "en-GB"),
  getUserDefaultMock: vi.fn((_key: string) => false),
}));

vi.mock("electron", () => ({
  app: {
    getSystemLocale: getSystemLocaleMock,
  },
  systemPreferences: {
    getUserDefault: getUserDefaultMock,
  },
}));

import * as ElectronApp from "./ElectronApp.ts";

describe("ElectronApp", () => {
  beforeEach(() => {
    getSystemLocaleMock.mockReset();
    getUserDefaultMock.mockReset();
  });

  it("keeps the macOS region override and hour cycle in the locale tag", () => {
    assert.strictEqual(ElectronApp.toSystemLocaleTag("en_GB"), "en-GB");
    assert.strictEqual(ElectronApp.toSystemLocaleTag("en-US@rg=nlzzzz", "h12"), "en-NL-u-hc-h12");
    assert.strictEqual(ElectronApp.toSystemLocaleTag("en_US@rg=nlzzzz"), "en-NL");
    assert.strictEqual(ElectronApp.toSystemLocaleTag("en-GB", "h23"), "en-GB-u-hc-h23");
  });

  it.effect.each([
    [{ LANG: "en_US.UTF-8", LC_NUMERIC: "en_US.UTF-8", LC_TIME: "en_DK.UTF-8" }, "en-US", "en-DK"],
    [{ LANG: "en_US.UTF-8", LC_NUMERIC: "de_DE.UTF-8" }, "de-DE", "en-US"],
    [{ LANG: "de_DE.UTF-8", LC_ALL: "", LC_NUMERIC: "" }, "de-DE", "de-DE"],
    [{ LANG: "en_US.UTF-8", LC_ALL: "de_DE.UTF-8", LC_NUMERIC: "en_US.UTF-8" }, "de-DE", "de-DE"],
    [{ LANG: "de_DE.UTF-8", LC_NUMERIC: "C.UTF-8" }, "en-US", "de-DE"],
    [{}, "en-US", "fr-FR"],
  ])("on Linux %j writes numbers as %s and times as %s", ([env, numbers, times]) =>
    Effect.gen(function* () {
      getSystemLocaleMock.mockReturnValue("fr-FR");
      assert.strictEqual(yield* ElectronApp.make.systemNumberLocale, numbers);
      assert.strictEqual(yield* ElectronApp.make.systemLocale, times);
    }).pipe(
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.Environment, env),
    ),
  );
});
