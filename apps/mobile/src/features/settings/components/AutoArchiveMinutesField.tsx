import { toAsciiDecimal } from "@t3tools/client-runtime/ascii-digits";
import { parseAutoArchiveMinutesInput } from "@t3tools/client-runtime/state/scoped-server-settings";
import { useGT, plural, part } from "gt-react-native";
import { useRef, useState } from "react";

import { AppTextInput, PLAIN_INPUT_LINE_STYLE } from "../../../components/ui/AppText";
import { cn } from "../../../lib/cn";

export interface AutoArchiveMinutesFieldProps {
  readonly value: number;
  readonly onValueChange: (value: number) => void;
  readonly disabled?: boolean;
}

export function AutoArchiveMinutesField(props: AutoArchiveMinutesFieldProps) {
  const gt = useGT();
  const [draft, setDraftState] = useState<string | null>(null);
  const draftRef = useRef<string | null>(null);
  const setDraft = (next: string | null) => {
    draftRef.current = next;
    setDraftState(next);
  };
  const commit = () => {
    const current = draftRef.current;
    if (current === null) return;
    setDraft(null);
    const parsed = parseAutoArchiveMinutesInput(toAsciiDecimal(current));
    if (!props.disabled && parsed !== null && parsed !== props.value) {
      props.onValueChange(parsed);
    }
  };

  return (
    <AppTextInput
      value={draft ?? String(props.value)}
      editable={!props.disabled}
      keyboardType="number-pad"
      returnKeyType="done"
      selectTextOnFocus
      className={cn(
        "min-h-10 min-w-18 rounded-xl px-3 py-1.5 text-right tabular-nums",
        props.disabled && "opacity-50",
      )}
      style={PLAIN_INPUT_LINE_STYLE}
      accessibilityLabel={gt`Minutes before auto-archive`}
      accessibilityValue={{
        text: gt`${plural(
          { count: props.value },
          {
            one: part`${{ count: props.value }} minute`,
            other: part`${{ count: props.value }} minutes`,
          },
        )}`,
      }}
      onFocus={() => {
        if (!props.disabled) setDraft(String(props.value));
      }}
      onChangeText={(text) => {
        if (!props.disabled) setDraft(text);
      }}
      onBlur={commit}
      onSubmitEditing={commit}
    />
  );
}
