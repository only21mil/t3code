import { useCommitOnBlur } from "~/hooks/useCommitOnBlur";
import { Input, type InputProps } from "./input";
import { Textarea, type TextareaProps } from "./textarea";

interface DraftProps {
  readonly value: string | null;
  readonly onCommit: (next: string) => void;
}

export type DraftInputProps = Omit<InputProps, "value" | "onChange" | "defaultValue"> &
  DraftProps & {
    readonly normalizeDraft?: (previous: string, next: string) => string;
    readonly trim?: boolean;
  };

/** Commit drafts without settings-wide rerenders or server round trips per keystroke. */
export function DraftInput({ value, onCommit, normalizeDraft, trim, ...rest }: DraftInputProps) {
  const bag = useCommitOnBlur(value, onCommit, normalizeDraft, trim);
  return <Input {...rest} {...bag} />;
}

/** Trims what it commits. Enter starts a new line instead of committing. */
export function DraftTextarea({
  value,
  onCommit,
  ...rest
}: Omit<TextareaProps, "value" | "onChange" | "defaultValue"> & DraftProps) {
  const { onKeyDown: _, ...bag } = useCommitOnBlur(value, onCommit, undefined, true);
  return <Textarea {...rest} {...bag} />;
}
