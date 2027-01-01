import {
  flattenThemeColor,
  getCustomMobileThemeVariables,
  readSavedMobileThemes,
  themeColorContrastRatio,
} from "@t3tools/shared/mobileTheme";
import { describe, expect, it } from "vite-plus/test";

import {
  copyOfInstalledTheme,
  readMobileThemeImport,
  setThemeDraftAdvanced,
  setThemeDraftColor,
  themeDraft,
  themeDraftProblem,
  themeDraftSections,
  themeFromDraft,
} from "./themeEditor.ts";

const file = JSON.stringify({
  version: 1,
  name: "Rosewood",
  appearance: "dark",
  colors: { canvas: "#20100f", accent: "tomato" },
});

describe("mobile themes", () => {
  it.each([
    ["light", "#ffffff", "#0000001a", null],
    ["light", "#ffffff", "#000000cc", "rgba(0, 0, 0, 0.8)"],
    ["dark", "#101010", "#ffffff1a", null],
    ["dark", "#101010", "#ffffffcc", "rgba(255, 255, 255, 0.8)"],
    ["dark", "#101010f2", "#ffffffcc", "rgba(255, 255, 255, 0.8)"],
  ] as const)(
    "keeps %s group counts readable on %s with %s and a white sidebar",
    (appearance, canvas, mutedForeground, preserved) => {
      const source = JSON.stringify({
        version: 1,
        name: "Split",
        appearance,
        colors: {
          canvas,
          surface: "#808080",
          surfaceRaised: "#101010",
          sidebar: "#ffffff",
          mutedForeground,
        },
      });
      const { theme } = readMobileThemeImport(source, []);
      const variables = getCustomMobileThemeVariables(theme.colors, appearance);
      const muted = variables["--color-foreground-muted"];
      const screen = flattenThemeColor(
        variables["--color-screen"],
        appearance === "dark" ? "#000000" : "#ffffff",
      );
      const painted = flattenThemeColor(muted, screen);
      expect(themeColorContrastRatio(painted, screen)).toBeGreaterThanOrEqual(4.5);
      if (preserved) expect(muted).toBe(preserved);
    },
  );

  it("reads a theme file, survives a restart, and offers a copy when it is installed", () => {
    const { theme, replaces } = readMobileThemeImport(file, []);
    expect(replaces).toBe(false);
    expect(readSavedMobileThemes(JSON.parse(JSON.stringify([theme])))).toEqual([theme]);
    expect(getCustomMobileThemeVariables(theme.colors, "dark")["--color-screen"]).toBe("#20100f");

    const again = readMobileThemeImport(file, [theme]);
    expect(again).toEqual({ theme, replaces: true });
    expect(copyOfInstalledTheme(again.theme, [theme])).toMatchObject({
      id: "rosewood-1",
      label: "Rosewood (1)",
    });
    const renamed = { ...theme, id: "other", label: "Rosewood (1)" };
    expect(copyOfInstalledTheme(theme, [theme, renamed]).label).toBe("Rosewood (2)");
  });

  it("drops saved entries it cannot read instead of the whole list", () => {
    const { theme } = readMobileThemeImport(file, []);
    expect(readSavedMobileThemes([null, { id: "dark", label: "Dark" }, theme, theme])).toEqual([
      theme,
    ]);
  });

  it("keeps an unfinished color out of the theme and stops the save", () => {
    let draft = { ...themeDraft(null), name: "Mine" };
    draft = setThemeDraftColor(draft, "dark", "accent", "#ff0000");
    draft = setThemeDraftColor(draft, "dark", "canvas", "#12");
    expect(themeDraftProblem(draft, [])?.appearance).toBe("dark");
    draft = setThemeDraftColor(draft, "dark", "canvas", "#101010");
    expect(themeDraftProblem(draft, [])).toBeNull();
    expect(themeFromDraft(draft)).toMatchObject({ id: "mine", managed: true });
    expect(themeDraftProblem(draft, [themeFromDraft(draft)])).not.toBeNull();
  });

  it("opens an imported theme with every color, so saving keeps them", () => {
    const { theme } = readMobileThemeImport(file, []);
    const draft = themeDraft(theme);
    expect(draft.advanced).toBe(true);
    expect(themeDraftSections(draft, "dark").length).toBeGreaterThan(1);
    expect(themeFromDraft(draft)).toEqual(theme);
    expect(themeFromDraft(setThemeDraftAdvanced(draft, false)).colors).not.toEqual(theme.colors);
  });
});
