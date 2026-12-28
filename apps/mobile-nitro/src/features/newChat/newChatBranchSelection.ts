type BranchPickerNavigation = {
  readonly addListener: (
    event: "beforeRemove",
    listener: (event: { readonly preventDefault: () => void }) => void,
  ) => () => void;
  readonly isFocused: () => boolean;
};

/** Keeps a branch picker open while Git switches, then reports whether it can close itself. */
export async function runBranchPickerCheckout<T>(
  navigation: BranchPickerNavigation,
  checkout: () => Promise<T>,
): Promise<{ readonly result: T; readonly shouldClose: boolean }> {
  const releaseRemovalGuard = navigation.addListener("beforeRemove", (event) => {
    event.preventDefault();
  });
  try {
    const result = await checkout();
    return { result, shouldClose: navigation.isFocused() };
  } finally {
    releaseRemovalGuard();
  }
}
