import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import { resolveWorktreeCleanup } from "@t3tools/shared/projectSettings";
import { expect, it } from "vite-plus/test";

import {
  environmentWorktreeCleanupPatch,
  parseWorktreeCleanupAge,
  projectWorktreeCleanupOverride,
} from "./worktreeCleanupSettings.ts";

it("changes one cleanup rule and keeps the others in effect", () => {
  const settings: ServerSettings = {
    ...DEFAULT_SERVER_SETTINGS,
    storageCleanup: { ...DEFAULT_SERVER_SETTINGS.storageCleanup, worktreeAfterDays: 3 },
    worktreeCleanup: {
      mode: "custom",
      rules: { ...resolveWorktreeCleanup(DEFAULT_SERVER_SETTINGS, null), worktreeAfterDays: 30 },
    },
  };

  // Another client changed a rule since these settings were read.
  const current: ServerSettings = {
    ...settings,
    worktreeCleanup: {
      mode: "custom",
      rules: { ...resolveWorktreeCleanup(settings, null), worktreeAfterDays: 7 },
    },
  };
  const saved = applyServerSettingsPatch(
    current,
    environmentWorktreeCleanupPatch(settings, { storageCleanup: { worktreeOnMerge: true } }),
  );
  expect(resolveWorktreeCleanup(saved, null)).toMatchObject({
    worktreeAfterDays: 7,
    worktreeOnMerge: true,
  });
  expect(
    projectWorktreeCleanupOverride(settings, ProjectId.make("project"), {
      mode: "custom",
      rules: { worktreeOnDelete: true },
    }),
  ).toMatchObject({ rules: { worktreeAfterDays: 30, worktreeOnDelete: true } });
});

it("parses Persian and Arabic-Indic digits for cleanup ages", () => {
  expect(parseWorktreeCleanupAge("worktreeAfterDays", "۷")).toBe(7);
  expect(parseWorktreeCleanupAge("worktreeAfterDays", "٧")).toBe(7);
  expect(parseWorktreeCleanupAge("worktreeAfterDays", "  ۱۴  ")).toBe(14);
  expect(parseWorktreeCleanupAge("worktreeAfterDays", "۱4")).toBe(14);
  expect(parseWorktreeCleanupAge("worktreeAfterDays", "۰")).toBe(1);
  expect(parseWorktreeCleanupAge("worktreeSettledAfterDays", "۰")).toBe(0);
  expect(parseWorktreeCleanupAge("worktreeSettledAfterDays", "٠")).toBe(0);
  expect(parseWorktreeCleanupAge("worktreeAfterDays", "۳۶۵۱")).toBe(3650);
  expect(parseWorktreeCleanupAge("worktreeAfterDays", "۷.۵")).toBeNull();
  expect(parseWorktreeCleanupAge("worktreeAfterDays", "-۷")).toBeNull();
  expect(parseWorktreeCleanupAge("worktreeAfterDays", "   ")).toBeNull();
});
