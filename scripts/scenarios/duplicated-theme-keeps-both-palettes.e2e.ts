import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "Duplicating a theme keeps its light and dark palettes",
  WEB,
  async ({ t3, app, screen, browser }) => {
    await t3.project("demo");
    await t3.open("/settings/appearance");

    await screen.getByRole("button", "Use dark mode", { exact: true }).tap();
    await screen.getByRole("button", "Duplicate Grove", { exact: true }).tap();
    await browser
      .locator("[data-theme-editor-panel]")
      .getByRole("button", "Create theme", { exact: true })
      .tap();

    const darkGroveCopy = screen.getByRole("button", "Use Grove copy dark mode", { exact: true });
    await expect(darkGroveCopy).toBeVisible();
    await expect(darkGroveCopy).toHaveAttribute("aria-pressed", "true");
    await expect(
      screen.getByRole("button", "Use Grove copy light mode", { exact: true }),
    ).toHaveAttribute("aria-pressed", "false");
    await app.screenshot("duplicated-grove-dark-active");

    // The standard theme has no stored definition, so its copy takes its palettes another way.
    await screen.getByRole("button", "Duplicate T3 Code", { exact: true }).tap();
    await browser
      .locator("[data-theme-editor-panel]")
      .getByRole("button", "Create theme", { exact: true })
      .tap();

    await expect(screen.getByRole("button", "Use T3 Code copy light mode")).toBeVisible();
    await app.screenshot("duplicated-t3-code");
    await expect(screen.getByRole("button", "Use T3 Code copy dark mode")).toBeVisible();

    // Start with the unseeded standard appearance so guided regeneration must retain the
    // palette edited before the user switches appearances.
    await screen.getByRole("button", "Use T3 Code theme", { exact: true }).tap();
    await screen.getByRole("button", "Create theme", { exact: true }).tap();
    const editor = browser.locator("[data-theme-editor-panel]");
    await editor.getByRole("textbox", "Theme name", { exact: true }).fill("Guided pair");
    await editor.getByRole("switch", "Use advanced theme colors").tap();
    await editor.getByRole("button", "Light", { exact: true }).tap();
    await editor.getByRole("textbox", "Background hex value", { exact: true }).fill("#123456");
    await editor.getByRole("switch", "Use advanced theme colors").tap();
    await editor.getByRole("button", "Dark", { exact: true }).tap();
    await editor.getByRole("button", "Create theme", { exact: true }).tap();

    await expect(screen.getByRole("button", "Use Guided pair light mode")).toBeVisible();
    await app.screenshot("advanced-guided-new-theme");
    await expect(screen.getByRole("button", "Use Guided pair dark mode")).toBeVisible();
  },
);
