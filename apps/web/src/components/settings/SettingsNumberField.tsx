import { useRef, useState, type ComponentProps } from "react";

import {
  NumberField,
  NumberFieldDecrement,
  NumberFieldGroup,
  NumberFieldIncrement,
  NumberFieldInput,
} from "../ui/number-field";
import { commitNumberFieldOnEnter } from "./commitNumberFieldOnEnter";

/** Saves on Enter, blur or a step. Escape drops typed text. A null commit means "show the saved value". */
export function SettingsNumberField({
  labels,
  placeholder,
  onValueChange,
  onCommit,
  ...props
}: Omit<ComponentProps<typeof NumberField>, "onValueCommitted" | "children" | "size"> & {
  labels: { readonly input: string; readonly decrease?: string; readonly increase?: string };
  placeholder?: string | undefined;
  onCommit: (next: number | null) => void;
}) {
  const edited = useRef(false);
  const refocusInput = useRef(false);
  const [resetKey, setResetKey] = useState(0);

  return (
    <NumberField
      {...props}
      key={resetKey}
      size="sm"
      onValueChange={(next, details) => {
        if (details.reason === "input-paste") edited.current = true;
        onValueChange?.(next, details);
      }}
      onValueCommitted={(next) => {
        edited.current = false;
        onCommit(next);
      }}
    >
      <NumberFieldGroup>
        {labels.decrease ? <NumberFieldDecrement aria-label={labels.decrease} /> : null}
        <NumberFieldInput
          ref={(node) => {
            if (!node || !refocusInput.current) return;
            refocusInput.current = false;
            node.focus();
            node.select();
          }}
          aria-label={labels.input}
          placeholder={placeholder}
          onChange={() => {
            edited.current = true;
          }}
          onBlur={() => {
            edited.current = false;
          }}
          onKeyDown={(event) => {
            commitNumberFieldOnEnter(event);
            if (event.key !== "Escape" || !edited.current) return;
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            // An unhandled Escape closes the settings page.
            event.preventDefault();
            event.stopPropagation();
            edited.current = false;
            // Remounting drops the typed text; a blur would commit it.
            refocusInput.current = true;
            setResetKey((current) => current + 1);
            onCommit(null);
          }}
        />
        {labels.increase ? <NumberFieldIncrement aria-label={labels.increase} /> : null}
      </NumberFieldGroup>
    </NumberField>
  );
}
