import { useEffect, useRef, type ChangeEvent } from "react";

type Save = (value: string, onFailed: () => void) => void;

export function useSettingsTextField(
  value: string,
  mixed: boolean,
  sourceKey: string,
  save: Save,
  normalize?: (previous: string, next: string) => string,
) {
  const ref = useRef<HTMLInputElement | HTMLTextAreaElement>(null);
  const draft = useRef("");
  const dirty = useRef(false);
  const pending = useRef<{ key: string; value: string } | null>(null);
  const failed = useRef<{ key: string; value: string } | null>(null);
  const source = useRef({ key: sourceKey, value, save });
  const setRef = (field: HTMLInputElement | HTMLTextAreaElement | null) => {
    ref.current = field;
  };
  // Keeps the uncontrolled DOM field in sync with settings pushed from another target.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- synchronizes an external DOM input
  useEffect(() => {
    const field = ref.current;
    const pendingSave = pending.current;
    if (pendingSave !== null && pendingSave.key === sourceKey && pendingSave.value === value)
      pending.current = null;
    else if (pendingSave !== null && pendingSave.key !== sourceKey) pending.current = null;
    const failedSave = failed.current;
    if (failedSave !== null && failedSave.key === sourceKey && failedSave.value !== value)
      failed.current = null;
    if (field && !dirty.current && pending.current === null && failed.current === null)
      field.value = mixed ? "" : value;
  }, [mixed, sourceKey, value]);
  const onFocus = (event: React.FocusEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    source.current = { key: sourceKey, value, save };
    draft.current = event.target.value;
  };
  const onChange = (event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    dirty.current = true;
    draft.current = normalize?.(draft.current, event.target.value) ?? event.target.value;
    event.target.value = draft.current;
  };
  const onBlur = (event: React.FocusEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    if (!dirty.current) return;
    const savedFrom = source.current;
    const next = draft.current.trim();
    dirty.current = false;
    if (savedFrom.key === sourceKey && !mixed && next === savedFrom.value) return;
    if (savedFrom.key !== sourceKey) event.target.value = mixed ? "" : value;
    pending.current = { key: savedFrom.key, value: next };
    savedFrom.save(next, () => {
      pending.current = null;
      failed.current = { key: savedFrom.key, value: savedFrom.value };
    });
  };
  return { ref: setRef, onFocus, onChange, onBlur };
}
