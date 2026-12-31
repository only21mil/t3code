import "~/index.css";

import { RegistryProvider } from "@effect/atom-react";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { compileResolvedKeybindingsConfig } from "@t3tools/shared/keybindings";
import { serverEnvironment } from "../../state/server";
import * as atomCommands from "../../state/use-atom-command";
import { toastManager } from "../ui/toast";

vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
  useEnvironmentsWithScope: ((environments: ReadonlyArray<{ environmentId: string }>) =>
    new Set(environments.map(({ environmentId }) => environmentId))) as never,
  readEnvironmentScope: () => true,
}));
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: vi.fn(() => vi.fn()) as never,
}));
const settingsScope = vi.hoisted(() => ({
  kind: "environment",
  environments: null as ReadonlyArray<{
    environmentId: string;
    label: string;
    serverConfig: {
      keybindings: ReturnType<typeof compileResolvedKeybindingsConfig>;
      keybindingsConfigPath: null;
      availableEditors: [];
    };
  }> | null,
}));
vi.mock(import("./SettingsScopeContext"), async (original) => ({
  ...(await original()),
  useSettingsScope: (() => {
    const defaultEnvironment = {
      environmentId: "env",
      label: "Build workstation",
      serverConfig: {
        keybindings: compileResolvedKeybindingsConfig([
          { command: "composer.sendBackground", key: "mod+alt+enter", when: "false" },
        ]),
        keybindingsConfigPath: null,
        availableEditors: [],
      },
    };
    const environments = settingsScope.environments ?? [defaultEnvironment];
    return {
      scope: { kind: settingsScope.kind, members: [] },
      environment: environments[0] ?? null,
      environments,
      connectedEnvironments: environments,
      targets: [],
      target: null,
    };
  }) as never,
}));
// Mounting every default row takes seconds on a loaded CI runner and timed these tests out.
const shownCommands = new Set([
  "sidebar.toggle",
  "composer.sendBackground",
  "chat.citeSelection",
  "terminal.toggle",
]);
vi.mock(import("./KeybindingsSettings.logic"), async (original) => {
  const logic = await original();
  return {
    ...logic,
    buildKeybindingRows: (...args) =>
      logic.buildKeybindingRows(...args).filter((row) => shownCommands.has(row.command)),
  };
});
import { KeybindingsSettingsPanel } from "./KeybindingsSettings";

it("unassigns a default shortcut and restores its condition when one is assigned again", async () => {
  const mutate = vi.fn(async () => ({ _tag: "Success", value: [] }));
  await vi.mocked(atomCommands.useAtomCommand).withImplementation(
    () => mutate as never,
    async () => {
      await using screen = await render(<KeybindingsSettingsPanel />);

      await screen.getByRole("button", { name: "Actions for Sidebar: Toggle" }).click();
      await screen.getByRole("menuitem", { name: "Unassign" }).click();
      expect(mutate).toHaveBeenLastCalledWith({
        environmentId: "env",
        input: {
          command: "sidebar.toggle",
          key: "mod+b",
          when: "false",
          replace: { command: "sidebar.toggle", key: "mod+b" },
        },
      });

      const unassigned = screen.getByRole("button", {
        name: "Edit shortcut for Composer: Start in Background: Unassigned",
      });
      const save = screen.getByRole("button", { name: "Save" });
      await unassigned.click();
      await userEvent.keyboard("{Control>}{Alt>}j{/Alt}{/Control}");
      await expect.element(save).toBeVisible();
      await userEvent.keyboard("{Escape}");
      await expect.element(save).not.toBeInTheDocument();

      await unassigned.click();
      await userEvent.keyboard("{Control>}{Alt>}j{/Alt}{/Control}");
      await save.click();
      expect(mutate).toHaveBeenLastCalledWith({
        environmentId: "env",
        input: expect.objectContaining({
          command: "composer.sendBackground",
          when: "composerFocus && draftThreadRoute",
          replace: { command: "composer.sendBackground", key: "mod+alt+enter", when: "false" },
        }),
      });
    },
  );
});

it("keeps environment-wide keybindings read-only while a project is selected", async () => {
  settingsScope.kind = "project";
  try {
    await using screen = await render(<KeybindingsSettingsPanel />);

    await expect.element(screen.getByRole("button", { name: "Add keybinding" })).toBeDisabled();
    await expect
      .element(screen.getByText("Environment-wide setting. Select All projects to change it."))
      .toBeVisible();
  } finally {
    settingsScope.kind = "environment";
  }
});

it("finds a command with no shortcut in search and assigns one", async () => {
  const mutate = vi.fn(async () => ({ _tag: "Success", value: [] }));
  await vi.mocked(atomCommands.useAtomCommand).withImplementation(
    () => mutate as never,
    async () => {
      await using screen = await render(<KeybindingsSettingsPanel />);

      await userEvent.type(screen.getByRole("searchbox", { name: "Search keybindings" }), "cite");
      await screen
        .getByRole("button", { name: "Edit shortcut for Chat: Cite Selection: Unassigned" })
        .click();
      await userEvent.keyboard("{Control>}{Alt>}j{/Alt}{/Control}");
      await screen.getByRole("button", { name: "Save" }).click();
      expect(mutate).toHaveBeenLastCalledWith({
        environmentId: "env",
        input: { command: "chat.citeSelection", key: expect.any(String) },
      });
    },
  );
});

it("re-enables Save when a When editor closes on an expression it could not parse", async () => {
  await using screen = await render(
    <RegistryProvider>
      <KeybindingsSettingsPanel />
    </RegistryProvider>,
  );
  const whenTrigger = screen.getByRole("button", { name: "Edit when clause for Terminal: Toggle" });
  const expression = screen.getByRole("textbox", { name: "When expression" });

  await whenTrigger.click();
  await userEvent.type(expression, "terminalFocus");
  await userEvent.type(expression, " &&");
  await expect.element(screen.getByRole("button", { name: "Save" })).toBeDisabled();

  await userEvent.keyboard("{Escape}");
  await whenTrigger.click();

  await expect.element(expression).toHaveValue("terminalFocus");
  await expect.element(screen.getByRole("button", { name: "Save" })).toBeEnabled();
});

it("adds a condition row that changes nothing until a variable is picked", async () => {
  await using screen = await render(
    <RegistryProvider>
      <KeybindingsSettingsPanel />
    </RegistryProvider>,
  );
  const expression = screen.getByRole("textbox", { name: "When expression" });

  await screen.getByRole("button", { name: "Edit when clause for Terminal: Toggle" }).click();
  await userEvent.type(expression, "!terminalFocus");
  await screen.getByRole("button", { name: "Condition" }).first().click();

  await expect.element(expression).toHaveValue("!terminalFocus");
  await expect.element(screen.getByRole("button", { name: "Negate condition" })).toBeVisible();

  await screen.getByRole("combobox").last().click();
  await screen.getByRole("option", { name: "terminalOpen" }).click();

  await expect.element(expression).toHaveValue("!terminalFocus && terminalOpen");
});

it("reports saved and failed environments honestly on partial multi-environment keybinding writes", async () => {
  const customConfig = compileResolvedKeybindingsConfig([
    { command: "chat.citeSelection", key: "ctrl+alt+j" },
  ]);
  const makeEnvironment = (environmentId: string, label: string) => ({
    environmentId,
    label,
    serverConfig: {
      keybindings: customConfig,
      keybindingsConfigPath: null,
      availableEditors: [] as [],
    },
  });
  settingsScope.kind = "all";
  settingsScope.environments = [
    makeEnvironment("env-a", "Workstation A"),
    makeEnvironment("env-b", "Workstation B"),
  ];

  let envAOutcome: "saved" | "interrupted" = "saved";
  const upsert = vi.fn(async (request: { environmentId: string }) => {
    if (request.environmentId === "env-b") {
      return AsyncResult.failure(Cause.fail(new Error("Connection lost")));
    }
    if (envAOutcome === "interrupted") {
      return AsyncResult.failure(Cause.interrupt());
    }
    return AsyncResult.success({ keybindings: customConfig, issues: [] });
  });
  const remove = vi.fn(async (request: { environmentId: string }) => {
    if (request.environmentId === "env-b") {
      return AsyncResult.failure(Cause.fail(new Error("Permission denied")));
    }
    return AsyncResult.success({ keybindings: [], issues: [] });
  });

  using notify = vi.spyOn(toastManager, "add").mockReturnValue("toast");

  try {
    await vi.mocked(atomCommands.useAtomCommand).withImplementation(
      ((command: unknown) => {
        if (command === serverEnvironment.upsertKeybinding) return upsert;
        if (command === serverEnvironment.removeKeybinding) return remove;
        return vi.fn();
      }) as never,
      async () => {
        await using screen = await render(<KeybindingsSettingsPanel />);

        // 1. Partial save: env-a succeeds, env-b fails -> no rollback RPCs, honest per-environment toast.
        await screen.getByRole("button", { name: "Actions for Sidebar: Toggle" }).click();
        await screen.getByRole("menuitem", { name: "Unassign" }).click();

        await expect.poll(() => notify.mock.calls.length).toBe(1);
        expect(upsert).toHaveBeenCalledTimes(2);
        expect(remove).not.toHaveBeenCalled();
        expect(notify).toHaveBeenLastCalledWith({
          title: "Setting saved on some environments",
          description: "Could not save on Workstation B: Connection lost\nSaved on Workstation A.",
          type: "error",
        });

        // 2. Interrupted + real failure: real error on env-b is not swallowed by env-a's interruption.
        envAOutcome = "interrupted";
        await screen.getByRole("button", { name: "Actions for Sidebar: Toggle" }).click();
        await screen.getByRole("menuitem", { name: "Unassign" }).click();

        await expect.poll(() => notify.mock.calls.length).toBe(2);
        expect(notify).toHaveBeenLastCalledWith({
          title: "Unable to save keybinding",
          description: "Could not save on Workstation B: Connection lost",
          type: "error",
        });

        // 3. Partial remove: env-a succeeds, env-b fails -> names both environments honestly.
        await screen.getByRole("button", { name: "Actions for Chat: Cite Selection" }).click();
        await screen.getByRole("menuitem", { name: "Remove" }).click();

        await expect.poll(() => notify.mock.calls.length).toBe(3);
        expect(remove).toHaveBeenCalledTimes(2);
        expect(notify).toHaveBeenLastCalledWith({
          title: "Setting saved on some environments",
          description:
            "Could not save on Workstation B: Permission denied\nSaved on Workstation A.",
          type: "error",
        });
      },
    );
  } finally {
    settingsScope.kind = "environment";
    settingsScope.environments = null;
  }
});
