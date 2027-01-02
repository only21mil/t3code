import type { ScopedSwitch } from "@t3tools/client-runtime/scoped-switch";
import { T, useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { useDelayedStatus } from "../../lib/useDelayedStatus";
import { type AppSymbolName, SymbolView } from "./AppSymbol";
import { AppActivityIndicator } from "./AppActivityIndicator";
import { AppText } from "./AppText";
import * as Dialog from "./Dialog";
import { ListRowLayout } from "./ListRowLayout";
import { ThemedSwitch } from "./ThemedSwitch";

/** One switch for every environment in scope. Mixed rows remember the last pick so a partial failure can be undone. */
export function ScopedSwitchRow(props: {
  readonly icon?: AppSymbolName;
  readonly label: string;
  /**
   * What the setting is for; the state's own note replaces it. Longer text belongs in the
   * section's footer unless `oneLine` is false.
   */
  readonly description?: string;
  /** Keeps the row to one line while there is no state note (default true). */
  readonly oneLine?: boolean;
  readonly state: ScopedSwitch;
  /**
   * `state` already has the new value. The row keeps its look, ignores taps, and swaps its icon for
   * a spinner when this takes long.
   */
  readonly saving: boolean;
  readonly onChange: (on: boolean) => void;
}) {
  const gt = useGT();
  const { label, state, saving } = props;
  const { details } = state;
  const description = state.note ?? props.description;
  const slow = useDelayedStatus(label, saving ? true : null, 500) !== null;
  const [picked, setPicked] = useState(false);
  const pick = (on: boolean) => {
    if (saving) return;
    setPicked(on);
    props.onChange(on);
  };
  return (
    <ListRowLayout
      {...(slow && props.icon !== undefined
        ? { leading: <AppActivityIndicator colorClassName="accent-icon-muted" /> }
        : { icon: props.icon })}
      label={label}
      description={description}
      oneLine={state.note !== null || props.oneLine !== false}
      accessory={
        <View className="flex-row items-center gap-2">
          {details === null ? null : (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Details for ${{ setting: label }}`}
              hitSlop={11}
              onPress={() => Dialog.alert(label, details)}
              className="active:opacity-60"
            >
              <SymbolView
                name="info.circle"
                size={20}
                tintColorClassName="accent-icon-muted"
                type="monochrome"
              />
            </Pressable>
          )}
          <View pointerEvents={saving ? "none" : "auto"}>
            {state.mixed ? (
              <Pressable
                accessibilityLabel={
                  picked
                    ? gt`Set ${{ label }} off for selected environments`
                    : gt`Set ${{ label }} on for selected environments`
                }
                accessibilityRole="button"
                accessibilityHint={description}
                accessibilityState={{ disabled: state.disabled || saving }}
                disabled={state.disabled || saving}
                className="rounded-full bg-subtle px-3 py-2 active:opacity-70"
                onPress={() => pick(!picked)}
              >
                <AppText className="text-sm font-t3-medium text-foreground" numberOfLines={1}>
                  {picked ? <T>Mixed · Set off</T> : <T>Mixed · Set on</T>}
                </AppText>
              </Pressable>
            ) : (
              <ThemedSwitch
                accessibilityLabel={label}
                accessibilityHint={description}
                disabled={state.disabled}
                style={{ alignSelf: "center" }}
                value={state.value}
                onValueChange={pick}
              />
            )}
          </View>
        </View>
      }
    />
  );
}
