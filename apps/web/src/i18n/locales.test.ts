import { describe, expect, it } from "vite-plus/test";

import { resolveWebLocaleSelection } from "./locales";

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
    expect(resolveWebLocaleSelection("system", pinned, ["fr-FR", "fr"], "fr-FR")).toEqual({
      catalogLocale: "fr",
      formattingLocale: "fr-FR",
    });
    expect(resolveWebLocaleSelection("system", pinned, [], undefined)).toEqual({
      catalogLocale: "en",
      formattingLocale: undefined,
    });
    expect(resolveWebLocaleSelection("de", pinned, ["fr-FR"])).toEqual({
      catalogLocale: "de",
      formattingLocale: "de",
    });
  });

  it("uses the desktop host region for System default numbers", () => {
    expect(resolveWebLocaleSelection("system", ["en-US"], ["de-DE"], "de-DE")).toEqual({
      catalogLocale: "de",
      formattingLocale: "de-DE",
    });
    expect(resolveWebLocaleSelection("system", ["de-DE"], ["de-DE"])).toEqual({
      catalogLocale: "de",
      formattingLocale: undefined,
    });
  });
});
