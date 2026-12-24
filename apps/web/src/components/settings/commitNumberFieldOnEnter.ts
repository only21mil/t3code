import type { KeyboardEvent } from "react";
import { flushSync } from "react-dom";

// Base UI commits on blur but not on Enter; refocus so keyboard users stay put.
// Escape empties the field first: an empty commit brings back the saved number.
export function commitNumberFieldOnEnter(event: KeyboardEvent<HTMLInputElement>) {
  const escape = event.key === "Escape";
  if (!escape && event.key !== "Enter") return;
  if (event.nativeEvent.isComposing || event.keyCode === 229) return;
  const input = event.currentTarget;
  const typed = input.value;
  if (escape) {
    input.setRangeText("", 0, typed.length);
    flushSync(() => input.dispatchEvent(new Event("input", { bubbles: true })));
  }
  flushSync(() => input.blur());
  input.focus();
  if (escape && input.value !== typed) {
    // An unhandled Escape closes the settings page.
    event.preventDefault();
    event.stopPropagation();
  }
}
