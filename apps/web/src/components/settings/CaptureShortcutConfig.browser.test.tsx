import type {
  DesktopBridge,
  DesktopCaptureConfigPreview,
  DesktopSnapShotState,
} from "@t3tools/contracts/ipc";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { userEvent } from "vite-plus/test/browser";
import { expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";

const bridge = vi.hoisted(() => ({
  getSnapShotState: vi.fn<DesktopBridge["getSnapShotState"]>(),
  onSnapShotEvent: vi.fn<DesktopBridge["onSnapShotEvent"]>(),
  previewSnapShotConfig: vi.fn(),
  applySnapShotConfig: vi.fn(),
  setSnapShotShortcutSuppressed: vi.fn(),
}));
const toast = vi.hoisted(() => vi.fn());
vi.mock(import("../../lib/desktopSnapShot"), async (original) => ({
  ...(await original()),
  getDesktopSnapShotBridge: () => bridge as never,
}));
vi.mock(import("../ui/toast"), async (original) => {
  const actual = await original();
  return { ...actual, toastManager: { ...actual.toastManager, add: toast } };
});

import { desktopSnapShotAtom, refreshDesktopSnapShotState } from "../../state/desktopSnapShot";
import { CaptureShortcutConfig } from "./CaptureShortcutConfig";

const preview: DesktopCaptureConfigPreview = {
  id: "approved-snapshot",
  path: "/config/niri/config.kdl",
  resolvedPath: "/config/niri/config.kdl",
  before: "binds {\n}\n",
  after: 'binds {\n    Ctrl+Shift+2 { spawn "gdbus"; }\n}\n',
  shortcut: "Ctrl+Shift+2",
  operation: "install",
};
const complete = vi.fn<() => Promise<void>>();

function setup() {
  const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux");
  bridge.setSnapShotShortcutSuppressed.mockReset().mockResolvedValue(undefined);
  bridge.previewSnapShotConfig.mockReset().mockResolvedValue(preview);
  bridge.applySnapShotConfig
    .mockReset()
    .mockResolvedValue({ backupPath: "/config/backup", warning: null });
  complete.mockReset().mockResolvedValue(undefined);
  toast.mockClear();
  return { [Symbol.dispose]: () => platform.mockRestore() };
}

async function renderConfig(desktop: "niri" | "hyprland" = "niri") {
  const state: DesktopSnapShotState = {
    mode: "portal",
    linuxBackend: desktop,
    shortcut: DEFAULT_CLIENT_SETTINGS.snapShotShortcut,
    shortcutRegistered: false,
    shortcutActionRegistered: true,
    shortcutMessage: null,
    message: null,
    shortcutConfigPath: preview.path,
    shortcutBinding: "manual binding",
  };
  const onSaved = vi.fn(async (): Promise<DesktopSnapShotState | undefined> => state);
  const config = (current: DesktopSnapShotState) => (
    <CaptureShortcutConfig state={current} onSaved={onSaved} onComplete={complete} />
  );
  const screen = await render(config(state));
  const { container } = screen;
  const button = (label: string) =>
    [...container.querySelectorAll("button")].find((element) => element.textContent === label);
  const recorder = () => container.querySelector<HTMLButtonElement>("button[aria-pressed]")!;
  return Object.assign(screen, {
    state,
    onSaved,
    config,
    button,
    recorder,
    diff: () => container.querySelector('[aria-label="Shortcut changes"]'),
    alert: () => container.querySelector('[role="alert"]'),
    advanced: () => container.querySelector("details")!,
    async click(label: string) {
      const target = button(label);
      expect(target, `button ${label}`).toBeDefined();
      await act(async () => target!.click());
    },
    async recordKeys(keys: string) {
      await userEvent.click(recorder());
      await userEvent.keyboard(keys);
    },
  });
}

it.each(["niri"] as const)(
  "shows the fallback before review and requires separate read and write approval on %s",
  async (desktop) => {
    using _env = setup();
    await using screen = await renderConfig(desktop);
    expect(screen.recorder().getAttribute("aria-label")).toBe(
      "Record snapshot shortcut, currently Ctrl+Shift+2",
    );
    await expect.element(screen.recorder()).not.toHaveAttribute("data-keybinding-capture");
    await userEvent.click(screen.recorder());
    await expect.element(screen.recorder()).toHaveAttribute("data-keybinding-capture", "");
    await userEvent.keyboard("{Escape}");
    await expect.element(screen.recorder()).not.toHaveAttribute("data-keybinding-capture");
    expect(screen.advanced().textContent).toContain("manual binding");
    expect(bridge.previewSnapShotConfig).not.toHaveBeenCalled();
    await screen.click("Review changes");
    expect(screen.recorder().getAttribute("aria-label")).toBe(
      "Record snapshot shortcut, currently Ctrl+Shift+2",
    );
    expect(bridge.applySnapShotConfig).not.toHaveBeenCalled();
    expect(screen.diff()).not.toBeNull();
    await screen.click("Save shortcut");
    expect(bridge.applySnapShotConfig).toHaveBeenCalledExactlyOnceWith(preview.id);
    expect(complete).toHaveBeenCalledOnce();
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ type: "success" }));
  },
);

it("requires a registered Niri action to install or confirm a shortcut, but not to remove it", async () => {
  using _env = setup();
  await using screen = await renderConfig();
  await screen.rerender(screen.config({ ...screen.state, shortcutActionRegistered: undefined }));
  await screen.click("Review changes");
  expect(screen.button("Save shortcut")?.disabled).toBe(true);
  expect(screen.button("I've added the shortcut")?.disabled).toBe(true);
  bridge.previewSnapShotConfig.mockResolvedValue({ ...preview, operation: "remove" });
  await screen.click("Remove shortcut…");
  expect(screen.button("Remove shortcut")?.disabled).toBe(false);
});

it.each(["save response", "newer shortcut event"])(
  "keeps setup open when a %s reports a Niri disconnect",
  async (source) => {
    using _env = setup();
    await using screen = await renderConfig();
    const registry = AtomRegistry.make();
    using _registry = { [Symbol.dispose]: () => registry.dispose() };
    bridge.onSnapShotEvent.mockReset().mockReturnValue(() => {});
    bridge.getSnapShotState.mockResolvedValue(screen.state);
    registry.mount(desktopSnapShotAtom);
    await screen.click("Review changes");

    const disconnected = {
      ...screen.state,
      shortcutActionRegistered: false,
      shortcutMessage: "The Niri capture endpoint disconnected. Restart T3 Code.",
    };
    bridge.getSnapShotState.mockResolvedValue(disconnected);
    if (source === "newer shortcut event") {
      const [notify] = bridge.onSnapShotEvent.mock.calls[0]!;
      bridge.getSnapShotState.mockImplementationOnce(async () => {
        notify({ type: "shortcut-changed" });
        return screen.state;
      });
    }
    screen.onSaved.mockImplementation(() => refreshDesktopSnapShotState(registry, vi.fn()));
    await screen.click("Save shortcut");

    expect(bridge.applySnapShotConfig).toHaveBeenCalledExactlyOnceWith(preview.id);
    expect(registry.get(desktopSnapShotAtom).state).toEqual(disconnected);
    expect(complete).not.toHaveBeenCalled();
    expect(toast).not.toHaveBeenCalled();
    await screen.rerender(screen.config(disconnected));
    expect(screen.container.textContent).toContain("Saved, but the shortcut needs attention");
    expect(screen.container.textContent).toContain("Restart T3 Code to finish connecting");
    expect(screen.container.textContent).not.toContain("from another app");
    expect(screen.advanced().textContent).toContain("/config/backup");
  },
);
