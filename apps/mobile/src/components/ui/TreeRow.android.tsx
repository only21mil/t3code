import { useState } from "react";
import { type LayoutChangeEvent, Pressable, useWindowDimensions, View } from "react-native";

import { cn } from "../../lib/cn";
import { SymbolView } from "./AppSymbol";
import { RowPressable } from "./RowPressable";
import {
  TREE_DISCLOSURE_SIZE,
  TREE_PAD_X,
  TREE_PAD_Y,
  TreeRowBody,
  TreeRowControls,
  TreeRowDisclosure,
  TreeRowMenu,
} from "./TreeRow.shared";
import type { TreeRowProps, TreeRowStop, TreeRowToggle } from "./TreeRow.types";
import { useAndroidControlSizing } from "./useAndroidControlSizing";

export { TREE_TEXT_INSET, TreeBranch } from "./TreeRow.shared";

/**
 * Reserves stop/toggle slots inside `RowPressable` and overlays 48dp sibling buttons so TalkBack
 * gets separate focus stops without nesting Pressables while `footer` keeps full width.
 */
export function TreeRow(props: TreeRowProps) {
  const { onPress, stop, toggle, menuActions = [] } = props;
  const { buttonSize } = useAndroidControlSizing();
  const { fontScale } = useWindowDimensions();
  const [headerBandHeight, setHeaderBandHeight] = useState<number | null>(null);
  const hasOverlayControls = stop != null || toggle != null;
  const needsMeasuredTop = hasOverlayControls && props.footer != null;

  const handleHeaderBandLayout = (event: LayoutChangeEvent) => {
    const nextHeight = event.nativeEvent.layout.height;
    setHeaderBandHeight((prev) => (prev === nextHeight ? prev : nextHeight));
  };

  const body = (
    <TreeRowBody
      {...props}
      onHeaderBandLayout={needsMeasuredTop ? handleHeaderBandLayout : undefined}
      controls={
        hasOverlayControls || onPress ? (
          <TreeRowControls>
            {stop ? <View style={{ width: buttonSize }} /> : null}
            {toggle ? (
              <View style={{ width: Math.max(0, buttonSize - TREE_PAD_X) }} />
            ) : onPress ? (
              <TreeRowDisclosure disclosure={props.disclosure} />
            ) : null}
          </TreeRowControls>
        ) : null
      }
    />
  );

  const accessibilityState =
    toggle && props.accessibilityState?.expanded === undefined
      ? { ...props.accessibilityState, expanded: toggle.expanded }
      : props.accessibilityState;
  const mainRow = onPress ? (
    <RowPressable
      accessibilityRole={props.accessibilityRole ?? "link"}
      accessibilityLabel={props.accessibilityLabel}
      accessibilityHint={props.accessibilityHint}
      accessibilityState={accessibilityState}
      accessibilityActions={menuActions.map(({ id, label }) => ({ name: id, label }))}
      onAccessibilityAction={(event) => {
        menuActions.find((action) => action.id === event.nativeEvent.actionName)?.onPress();
      }}
      onPress={onPress}
      className="active:opacity-70"
    >
      {body}
    </RowPressable>
  ) : (
    <View
      accessible
      accessibilityLabel={props.accessibilityLabel}
      accessibilityHint={props.accessibilityHint}
      accessibilityState={accessibilityState}
    >
      {body}
    </View>
  );

  const row =
    onPress && menuActions.length > 0 ? (
      <TreeRowMenu title={props.title} actions={menuActions}>
        {mainRow}
      </TreeRowMenu>
    ) : (
      mainRow
    );
  if (!hasOverlayControls) return row;

  const endOffset = toggle ? buttonSize : TREE_PAD_X + (onPress ? TREE_DISCLOSURE_SIZE : 0);
  // Before the first layout pass, estimate from footnote (19) + gap (2) + caption1 (17);
  // `onHeaderBandLayout` replaces this with the exact wrapped/scaled header band height.
  const effectiveHeaderHeight = headerBandHeight ?? 19 * fontScale + 2 + 17 * fontScale;
  const footerAlignedTop = Math.max(
    0,
    Math.round(TREE_PAD_Y + effectiveHeaderHeight / 2 - buttonSize / 2),
  );
  const overlayVerticalStyle = props.footer ? { top: footerAlignedTop } : { top: 0, bottom: 0 };

  return (
    <View className="relative">
      {row}
      {stop ? (
        <View
          pointerEvents="box-none"
          className="absolute justify-center"
          style={{
            end: endOffset,
            ...overlayVerticalStyle,
          }}
        >
          <AndroidCompactStopButton stop={stop} buttonSize={buttonSize} />
        </View>
      ) : null}
      {toggle ? (
        <View
          pointerEvents="box-none"
          className="absolute justify-center"
          style={{
            end: 0,
            ...overlayVerticalStyle,
          }}
        >
          <AndroidToggleChildrenButton toggle={toggle} buttonSize={buttonSize} />
        </View>
      ) : null}
    </View>
  );
}

function AndroidToggleChildrenButton(props: {
  readonly toggle: TreeRowToggle;
  readonly buttonSize: number;
}) {
  const { buttonSize, toggle } = props;
  return (
    <Pressable
      accessible
      accessibilityRole="button"
      accessibilityLabel={toggle.accessibilityLabel}
      accessibilityState={{ expanded: toggle.expanded }}
      onPress={toggle.onPress}
      android_ripple={{
        borderless: true,
        radius: Math.round(buttonSize / 2),
      }}
      className="items-center justify-center active:opacity-70"
      style={{ width: buttonSize, height: buttonSize }}
    >
      <SymbolView
        name={toggle.expanded ? "chevron.up" : "chevron.down"}
        size={TREE_DISCLOSURE_SIZE}
        tintColorClassName="accent-chevron"
        type="monochrome"
        weight="semibold"
      />
    </Pressable>
  );
}

function AndroidCompactStopButton(props: {
  readonly stop: TreeRowStop;
  readonly buttonSize: number;
}) {
  const { disabled } = props.stop;
  const { buttonSize } = props;
  return (
    // Never `disabled`: a disabled Pressable declines the touch and the sibling row underneath would open instead.
    <Pressable
      accessible
      accessibilityRole="button"
      accessibilityLabel={props.stop.accessibilityLabel}
      accessibilityState={{ disabled: Boolean(disabled) }}
      onPress={disabled ? undefined : props.stop.onPress}
      android_ripple={
        disabled
          ? undefined
          : {
              borderless: true,
              radius: Math.round(buttonSize / 2),
            }
      }
      className={cn("items-center justify-center", !disabled && "active:opacity-70")}
      style={{ width: buttonSize, height: buttonSize }}
    >
      <View
        className={cn(
          "size-7 items-center justify-center rounded-full",
          disabled ? "bg-subtle-strong" : "bg-danger",
        )}
      >
        <SymbolView
          name="stop.fill"
          size={12}
          tintColorClassName={disabled ? "accent-icon-subtle" : "accent-danger-foreground"}
        />
      </View>
    </Pressable>
  );
}
