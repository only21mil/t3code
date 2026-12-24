import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type { ProjectGroup } from "./projectGrouping.ts";
import {
  isSettingsConfigPending,
  isSettingsScopeConfigPending,
  trackSettingsSave,
} from "./sharedSettings.ts";

const ready = { connection: { phase: "connected" as const }, serverConfig: {} };
const awaitingConfig = { connection: { phase: "connected" as const }, serverConfig: null };
const connecting = { connection: { phase: "connecting" as const }, serverConfig: null };
const offline = { connection: { phase: "offline" as const }, serverConfig: null };

describe("isSettingsConfigPending", () => {
  it("waits while an environment is connecting or its config is arriving, unless one is ready", () => {
    expect(isSettingsConfigPending([offline, connecting])).toBe(true);
    expect(isSettingsConfigPending([awaitingConfig])).toBe(true);
    expect(isSettingsConfigPending([connecting, ready])).toBe(false);
    expect(isSettingsConfigPending([offline])).toBe(false);
  });
});

describe("isSettingsScopeConfigPending", () => {
  const local = EnvironmentId.make("local");
  const remote = EnvironmentId.make("remote");
  const environments = [
    [local, connecting],
    [remote, ready],
  ] as const;
  const projectGroups = [
    { key: "app", members: [{ project: { environmentId: local } }] },
  ] as unknown as ProjectGroup[];

  it("a selected project waits for its own environments even when another is ready", () => {
    expect(
      isSettingsScopeConfigPending(environments, {
        selectedIds: null,
        selectedProjectKey: null,
        projectGroups,
      }),
    ).toBe(false);
    expect(
      isSettingsScopeConfigPending(environments, {
        selectedIds: null,
        selectedProjectKey: "app",
        projectGroups,
      }),
    ).toBe(true);
    expect(
      isSettingsScopeConfigPending(environments, {
        selectedIds: new Set([remote]),
        selectedProjectKey: "app",
        projectGroups,
      }),
    ).toBe(false);
  });
});

describe("trackSettingsSave", () => {
  const saved = { ...DEFAULT_SERVER_SETTINGS, autoUpdateProviders: true };
  const otherClient = { ...saved, enableAssistantStreaming: true };

  it.each<[string, ServerSettings | null, ServerSettings | null]>([
    ["waits for settings that arrive after the reply", null, saved],
    ["does not wait when they arrived before it", saved, null],
    ["does not wait when another client has changed them since", otherClient, null],
  ])("%s", async (_name, beforeReply, afterReply) => {
    const registry = AtomRegistry.make();
    const settings = Atom.make<ServerSettings | null>(DEFAULT_SERVER_SETTINGS);
    const shown = trackSettingsSave(registry, settings);
    if (beforeReply) registry.set(settings, beforeReply);
    let done = false;
    const save = shown(saved).then(() => (done = true));
    await Promise.resolve();
    expect(done).toBe(afterReply === null);
    if (afterReply) registry.set(settings, afterReply);
    await save;
    registry.dispose();
  });
});
