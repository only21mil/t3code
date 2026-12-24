import { type ChangeEvent, type FocusEvent, type KeyboardEvent, useRef, useState } from "react";

type TextBox = HTMLInputElement | HTMLTextAreaElement;

/** `value` is null while the selected targets differ, so an edit back to empty still commits. */
export function useCommitOnBlur(
  value: string | null,
  onCommit: (next: string) => void,
  normalizeDraft?: (previous: string, next: string) => string,
  trim = false,
) {
  const [draft, setDraft] = useState<string | null>(null);
  const valueOnFocus = useRef(value);
  const committed = trim && draft !== null ? draft.trim() : draft;

  return {
    value: draft ?? value ?? "",
    onChange: (event: ChangeEvent<TextBox>) => {
      const next = event.target.value;
      setDraft(normalizeDraft ? normalizeDraft(draft ?? value ?? "", next) : next);
    },
    onFocus: () => {
      // A draft kept through a window switch goes on, unless the setting changed elsewhere meanwhile.
      const resumes = draft !== null && (value === committed || value === valueOnFocus.current);
      valueOnFocus.current = value;
      if (!resumes) setDraft(value);
    },
    onBlur: ({ currentTarget }: FocusEvent<TextBox>) => {
      // Switching windows blurs the box but leaves it the active element, so an edited draft stays.
      const windowSwitch = currentTarget.ownerDocument.activeElement === currentTarget;
      const edited = draft !== null && draft !== valueOnFocus.current;
      if (!windowSwitch || !edited) setDraft(null);
      if (committed !== null && committed !== valueOnFocus.current && committed !== value) {
        onCommit(committed);
      }
    },
    onKeyDown: (event: KeyboardEvent<TextBox>) => {
      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
      if (event.key === "Enter") {
        event.preventDefault();
        event.currentTarget.blur();
      }
    },
  };
}
