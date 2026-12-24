import { describe, expect, it } from "vite-plus/test";

import { resolveNumberLocale, resolveWebLocaleSelection } from "./locales";

describe("resolveWebLocaleSelection", () => {
  it.each([
    ["system", ["zh-TW", "en-GB"], "en", undefined],
    ["de", ["en-US"], "de", "de"],
  ] as const)("%s with browser languages %j", (language, browserLocales, catalog, formatting) => {
    expect(resolveWebLocaleSelection(language, browserLocales)).toEqual({
      catalogLocale: catalog,
      formattingLocale: formatting,
    });
  });

  it("system follows the desktop OS languages over the pinned browser list", () => {
    const pinned = ["en-US", "fr-FR", "fr"];
    expect(resolveWebLocaleSelection("system", pinned, ["fr-FR", "fr"])).toEqual({
      catalogLocale: "fr",
      formattingLocale: undefined,
    });
    expect(resolveWebLocaleSelection("system", pinned, [])).toEqual({
      catalogLocale: "en",
      formattingLocale: undefined,
    });
    expect(resolveWebLocaleSelection("de", pinned, ["fr-FR"])).toEqual({
      catalogLocale: "de",
      formattingLocale: "de",
    });
  });
});

describe("resolveNumberLocale", () => {
  it.each([
    ["system", "de-DE", "de-DE"],
    ["system", undefined, undefined],
    ["system", "not a tag", undefined],
    ["de", "de-DE", "de-DE"],
    ["de", "de-CH", "de-CH"],
    ["de", undefined, undefined],
    ["en", "de-DE", undefined],
  ])("%s on a host with %s numbers", (language, host, expected) => {
    expect(resolveNumberLocale(language, host)).toBe(expected);
  });
});
