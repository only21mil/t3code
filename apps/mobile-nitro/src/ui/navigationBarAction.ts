/** Routes a native navigation bar action ID to its matching menu row or declared header action. */
export function dispatchNavigationBarAction(input: {
  readonly id: string;
  readonly menuItems: ReadonlyArray<{ readonly id: string; readonly onPress: () => void }>;
  readonly actions?: {
    readonly items: ReadonlyArray<{ readonly id: string }>;
    readonly onSelect: (id: string) => void;
  };
}): boolean {
  const item = input.menuItems.find((entry) => entry.id === input.id);
  if (item !== undefined) {
    item.onPress();
    return true;
  }
  if (input.actions?.items.some((entry) => entry.id === input.id) === true) {
    input.actions.onSelect(input.id);
    return true;
  }
  return false;
}
