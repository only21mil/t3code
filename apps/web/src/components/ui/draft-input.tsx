import { useCommitOnBlur } from "~/hooks/useCommitOnBlur";
import { Input, type InputProps } from "./input";

export type DraftInputProps = Omit<InputProps, "value" | "onChange" | "defaultValue"> & {
  readonly value: string;
  readonly onCommit: (next: string) => void;
  readonly normalizeDraft?: (previous: string, next: string) => string;
};

/** Commit drafts without settings-wide rerenders or server round trips per keystroke. */
export function DraftInput({
  value,
  onCommit,
  normalizeDraft,
  onFocus,
  onBlur,
  ...rest
}: DraftInputProps) {
  const bag = useCommitOnBlur(value, onCommit, normalizeDraft);
  return (
    <Input
      {...rest}
      {...bag}
      onFocus={(event) => {
        bag.onFocus();
        onFocus?.(event);
      }}
      onBlur={(event) => {
        bag.onBlur();
        onBlur?.(event);
      }}
    />
  );
}
