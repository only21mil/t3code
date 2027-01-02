import type { AccessibilityActionEvent } from "react-native";
import { Pressable, View } from "react-native";

import { cn } from "../../lib/cn";
import { SymbolView } from "./AppSymbol";
import { RowPressable } from "./RowPressable";
import {
  TREE_DISCLOSURE_SIZE,
  TreeRowBody,
  TreeRowControls,
  TreeRowDisclosure,
  TreeRowMenu,
} from "./TreeRow.shared";
import type { TreeRowProps, TreeRowStop, TreeRowToggle } from "./TreeRow.types";

export { TREE_TEXT_INSET, TreeBranch } from "./TreeRow.shared";

/**
 * The whole row is one VoiceOver element, so Stop sits inside it and is offered as a custom
 * action. Its 44pt box is a real layout box, so a touch anywhere in it never reaches the row.
 */
export function TreeRow(props: TreeRowProps) {
  const { onPress, stop, toggle, menuActions = [] } = props;
  const body = (
    <TreeRowBody
      {...props}
      controls={
        stop || toggle || onPress ? (
          <TreeRowControls>
            {stop ? <CompactStopButton stop={stop} /> : null}
            {toggle ? (
              <ToggleChildrenButton toggle={toggle} />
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
  const accessibility = {
    accessible: true,
    accessibilityLabel: props.accessibilityLabel,
    accessibilityRole: onPress ? (props.accessibilityRole ?? "link") : undefined,
    accessibilityHint: props.accessibilityHint,
    accessibilityState,
    accessibilityActions: [
      ...(onPress ? [{ name: "activate" }] : []),
      ...(toggle ? [{ name: "toggle", label: toggle.accessibilityLabel }] : []),
      ...(stop && !stop.disabled ? [{ name: "stop", label: stop.accessibilityLabel }] : []),
      ...menuActions.map((action) => ({ name: action.id, label: action.label })),
    ],
    onAccessibilityAction: (event: AccessibilityActionEvent) => {
      if (event.nativeEvent.actionName === "activate") onPress?.();
      if (event.nativeEvent.actionName === "toggle") toggle?.onPress();
      if (event.nativeEvent.actionName === "stop" && stop && !stop.disabled) stop.onPress();
      menuActions.find((action) => action.id === event.nativeEvent.actionName)?.onPress();
    },
  };
  if (!onPress) return <View {...accessibility}>{body}</View>;
  const row = (
    <RowPressable {...accessibility} onPress={onPress} className="active:opacity-70">
      {body}
    </RowPressable>
  );
  return menuActions.length > 0 ? (
    // iOS exposes the menu around the row to VoiceOver, not the row, so both carry the actions.
    <TreeRowMenu title={props.title} actions={menuActions} accessibility={accessibility}>
      {row}
    </TreeRowMenu>
  ) : (
    row
  );
}

function ToggleChildrenButton(props: { readonly toggle: TreeRowToggle }) {
  return (
    <Pressable
      accessible={false}
      onPress={props.toggle.onPress}
      className="-mr-3 size-11 items-center justify-center active:opacity-60"
    >
      <SymbolView
        name={props.toggle.expanded ? "chevron.up" : "chevron.down"}
        size={TREE_DISCLOSURE_SIZE}
        tintColorClassName="accent-chevron"
        type="monochrome"
        weight="semibold"
      />
    </Pressable>
  );
}

function CompactStopButton(props: { readonly stop: TreeRowStop }) {
  const { disabled } = props.stop;
  return (
    // Never `disabled`: a disabled Pressable declines the touch and the row would open instead.
    <Pressable
      accessible={false}
      onPress={disabled ? undefined : props.stop.onPress}
      className="size-11 items-center justify-center"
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
