import { describe, expect, it } from "@effect/vitest";

import { runBranchPickerCheckout } from "./newChatBranchSelection.ts";

function navigationFixture() {
  let focused = true;
  let beforeRemove: ((event: { readonly preventDefault: () => void }) => void) | undefined;
  let released = 0;

  const navigation = {
    addListener: (
      _event: "beforeRemove",
      listener: (event: { readonly preventDefault: () => void }) => void,
    ) => {
      beforeRemove = listener;
      return () => {
        beforeRemove = undefined;
        released += 1;
      };
    },
    isFocused: () => focused,
  };

  return {
    navigation,
    closeAttempt: () => {
      let prevented = false;
      beforeRemove?.({ preventDefault: () => (prevented = true) });
      return prevented;
    },
    blur: () => {
      focused = false;
    },
    released: () => released,
  };
}

describe("runBranchPickerCheckout", () => {
  it("blocks dismissal while switching and skips a late close after the picker loses focus", async () => {
    const fixture = navigationFixture();
    const checkout = Promise.withResolvers<string>();
    const pending = runBranchPickerCheckout(fixture.navigation, () => checkout.promise);

    expect(fixture.closeAttempt()).toBe(true);
    fixture.blur();
    checkout.resolve("feature");

    await expect(pending).resolves.toEqual({ result: "feature", shouldClose: false });
    expect(fixture.released()).toBe(1);
  });

  it("allows the caller to close after a focused checkout finishes", async () => {
    const fixture = navigationFixture();

    await expect(
      runBranchPickerCheckout(fixture.navigation, async () => "feature"),
    ).resolves.toEqual({ result: "feature", shouldClose: true });
    expect(fixture.closeAttempt()).toBe(false);
    expect(fixture.released()).toBe(1);
  });
});
