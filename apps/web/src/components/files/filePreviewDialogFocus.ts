export interface Opener {
  readonly element: Element | null;
  readonly focusVisible: boolean;
}

/**
 * Refocuses the link that opened the dialog the way it was focused. After a mouse click, visible
 * focus would open the link's path tooltip over the links above it.
 */
export function refocusOpener({ element, focusVisible }: Opener): false {
  // Opening the file in the panel can have moved focus there already.
  const openerWindow = element?.ownerDocument.defaultView;
  if (
    openerWindow !== null &&
    openerWindow !== undefined &&
    element instanceof openerWindow.HTMLElement &&
    element.isConnected &&
    element.ownerDocument.activeElement?.matches(
      "body, [data-slot=dialog-popup], [data-slot=dialog-popup] *",
    ) !== false
  ) {
    element.focus({ preventScroll: true, focusVisible });
  }
  return false;
}
