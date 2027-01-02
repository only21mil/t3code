import type { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { useState } from "react";
import { createPortal } from "react-dom";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { OwnerWindowContext } from "../../lib/ownerWindow";
import { act, render } from "../../../test/render";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { PortalContainerContext } from "../ui/portal-container";
import { ProviderModelPicker } from "./ProviderModelPicker";

const instanceId = ProviderInstanceId.make("codex");

function Picker({
  keybindings = [],
  onToggleModel,
}: {
  keybindings?: ResolvedKeybindingsConfig;
  onToggleModel?: (instance: ProviderInstanceId, model: string) => void;
}) {
  const [model, setModel] = useState("original");
  return (
    <>
      <output aria-label="Selected model">{model}</output>
      <ProviderModelPicker
        environmentId={null}
        activeInstanceId={instanceId}
        model={model}
        lockedProvider={null}
        instanceEntries={deriveProviderInstanceEntries([
          {
            instanceId,
            driver: ProviderDriverKind.make("codex"),
            enabled: true,
            installed: true,
            version: null,
            status: "ready",
            auth: { status: "authenticated" },
            checkedAt: "2026-01-01T00:00:00.000Z",
            models: [],
            slashCommands: [],
            skills: [],
          },
        ])}
        keybindings={keybindings}
        modelOptionsByInstance={
          new Map([
            [
              instanceId,
              [
                { slug: "original", name: "Original model" },
                { slug: "target", name: "Target model" },
              ],
            ],
          ])
        }
        settingLabel="Fallback model"
        {...(onToggleModel ? { onToggleModel } : {})}
        onInstanceModelChange={(_, selected) => setModel(selected)}
      />
    </>
  );
}

it("keeps composition, modified and repeated keys out of model selection and dismissal", async () => {
  await using screen = await render(<Picker />);
  await page.getByRole("button", { name: "Fallback model: Original model" }).click();
  const search = page.getByPlaceholder("Search models...");
  await search.fill("Target");
  await expect.element(page.getByRole("option", { name: /Target model/ })).toBeVisible();

  for (const nativeEvent of [
    { isComposing: true },
    { keyCode: 229 },
    { ctrlKey: true },
    { repeat: true },
  ]) {
    for (const key of ["Enter", "Escape"]) {
      const event = new KeyboardEvent("keydown", {
        key,
        ...nativeEvent,
        bubbles: true,
        cancelable: true,
      });
      await act(() => search.element().dispatchEvent(event));
      expect(event.defaultPrevented).toBe(false);
      await expect.element(search).toBeVisible();
      await expect
        .element(screen.getByRole("status", { name: "Selected model" }))
        .toHaveTextContent("original");
    }
  }

  await userEvent.keyboard("{Enter}");
  await expect.element(search).not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("status", { name: "Selected model" }))
    .toHaveTextContent("target");
  await page.getByRole("button", { name: "Fallback model: Target model" }).click();
  await expect.element(search).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(search).not.toBeInTheDocument();
});

it("toggles the highlighted model with Shift+Enter", async () => {
  const onToggleModel = vi.fn();
  await using _screen = await render(<Picker onToggleModel={onToggleModel} />);
  await page.getByRole("button", { name: "Fallback model: Original model" }).click();
  const search = page.getByPlaceholder("Search models...");
  await search.fill("Target");
  await userEvent.keyboard("{Shift>}{Enter}{/Shift}");
  expect(onToggleModel).toHaveBeenCalledExactlyOnceWith(instanceId, "target");
  await expect.element(search).toBeVisible();
});

it("locks background scroll on the owning pop-out window instead of the main window", async () => {
  const popout = window.open("about:blank", "", "popup,width=640,height=480");
  if (popout === null) throw new Error("expected pop-out window to open");
  using _popout = { [Symbol.dispose]: () => popout.close() };

  await using _screen = await render(
    createPortal(
      <OwnerWindowContext value={popout}>
        <PortalContainerContext value={popout.document.body}>
          <Picker />
        </PortalContainerContext>
      </OwnerWindowContext>,
      popout.document.body,
    ),
  );

  const trigger = popout.document.querySelector<HTMLButtonElement>(
    'button[aria-label="Fallback model: Original model"]',
  );
  if (trigger === null) throw new Error("expected model picker trigger in pop-out");
  await act(() => trigger.click());
  const pickerContent = await vi.waitFor(() => {
    const node = popout.document.querySelector<HTMLElement>("[data-model-picker-content]");
    expect(node).not.toBeNull();
    return node!;
  });

  const PopoutWheelEvent = (popout as typeof window).WheelEvent;
  const wheel = (target: EventTarget, Wheel: typeof WheelEvent = PopoutWheelEvent) => {
    const event = new Wheel("wheel", { bubbles: true, cancelable: true, deltaY: 120 });
    target.dispatchEvent(event);
    return event.defaultPrevented;
  };

  expect(wheel(popout.document.body)).toBe(true);
  expect(popout.document.body.style.overflow).toBe("hidden");
  expect(wheel(pickerContent)).toBe(false);
  expect(wheel(document.body, WheelEvent)).toBe(false);
  expect(document.body.style.overflow).not.toBe("hidden");

  await act(() => trigger.click());
  await vi.waitFor(() =>
    expect(popout.document.querySelector("[data-model-picker-content]")).toBeNull(),
  );
  expect(wheel(popout.document.body)).toBe(false);
  expect(popout.document.body.style.overflow).toBe("");
});

it("keeps a provider whose instance ID is favorites separate from the Favorites tab", async () => {
  const favoritesInstanceId = ProviderInstanceId.make("favorites");
  const entry = (id: ProviderInstanceId, displayName: string) => ({
    instanceId: id,
    driver: ProviderDriverKind.make("codex"),
    displayName,
    enabled: true,
    installed: true,
    version: null,
    status: "ready" as const,
    auth: { status: "authenticated" as const },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
  });
  const modelOptionsByInstance = new Map([
    [instanceId, [{ slug: "default-model", name: "Default model" }]],
    [favoritesInstanceId, [{ slug: "work-model", name: "Work model" }]],
  ]);
  const instanceEntries = deriveProviderInstanceEntries([
    entry(instanceId, "Codex"),
    entry(favoritesInstanceId, "Work"),
  ]);

  await using _screen = await render(
    <ProviderModelPicker
      environmentId={null}
      activeInstanceId={instanceId}
      model="default-model"
      lockedProvider={null}
      instanceEntries={instanceEntries}
      keybindings={[
        {
          command: "modelPicker.nextProvider",
          shortcut: {
            key: "n",
            metaKey: false,
            ctrlKey: true,
            shiftKey: false,
            altKey: false,
            modKey: false,
          },
        },
      ]}
      modelOptionsByInstance={modelOptionsByInstance}
      settingLabel="Model"
      onInstanceModelChange={() => {}}
    />,
  );

  await page.getByRole("button", { name: "Model: Default model" }).click();
  await expect.element(page.getByPlaceholder("Search models...")).toBeVisible();

  const workTab = page.getByRole("button", { name: "Work" });
  const favoritesTab = page.getByRole("button", { name: "Favorites" });
  await workTab.click();

  await expect.element(workTab).toHaveAttribute("aria-pressed", "true");
  await expect.element(favoritesTab).toHaveAttribute("aria-pressed", "false");
  await expect.element(page.getByRole("option", { name: /Work model/ })).toBeVisible();
  await expect.element(page.getByText("No favorites yet")).not.toBeInTheDocument();
  await expect.element(page.getByRole("option", { name: /Default model/ })).not.toBeInTheDocument();

  // The selection indicator should align with Work, not the Favorites button.
  const indicator = document.querySelector<HTMLElement>("[data-model-picker-selected-indicator]");
  const workItem = workTab.element().closest<HTMLElement>("[data-model-picker-provider]");
  const indicatorTop = indicator ? Number.parseFloat(indicator.style.top) : Number.NaN;
  const expectedTop = workItem ? workItem.offsetTop + workItem.offsetHeight / 2 - 10 : Number.NaN;
  expect(indicatorTop).toBe(expectedTop);

  // Cycling from Work must advance past Work (wrapping to Favorites), not stay at index 0 (Codex).
  await userEvent.keyboard("{Control>}n{/Control}");
  await expect.element(favoritesTab).toHaveAttribute("aria-pressed", "true");
  await expect.element(workTab).toHaveAttribute("aria-pressed", "false");
  await expect.element(page.getByText("No favorites yet")).toBeVisible();
  await expect.element(page.getByRole("option", { name: /Work model/ })).not.toBeInTheDocument();

  // Search still finds Work's model when on Favorites.
  await page.getByPlaceholder("Search models...").fill("Work model");
  await expect.element(page.getByRole("option", { name: /Work model/ })).toBeVisible();
});
