import { useSyncExternalStore } from "react";
import { useNavigation, useRoute } from "nitro-ui-navigation";

import { useOptionalSplitView, useSplitRole } from "../navigation/splitView.ts";
import { currentAppState, onAppStateChange } from "../platform/deviceSignals.ts";

/**
 * Whether the screen is focused or visibly active as a sidebar beside a detail column in an
 * expanded split view. On compact phones (`isCollapsed`), this matches `navigation.isFocused()`.
 */
export function useIsFocused(): boolean {
  const navigation = useNavigation();
  const split = useOptionalSplitView();
  const role = useSplitRole();
  const expandedSidebar = role === "sidebar" && split !== null && !split.isCollapsed;
  const parent = expandedSidebar ? navigation.getParent() : undefined;

  return useSyncExternalStore(
    (onChange) => {
      const offFocus = navigation.addListener("focus", onChange);
      const offBlur = navigation.addListener("blur", onChange);
      if (parent === undefined) {
        return () => {
          offFocus();
          offBlur();
        };
      }
      const offParentFocus = parent.addListener("focus", onChange);
      const offParentBlur = parent.addListener("blur", onChange);
      return () => {
        offFocus();
        offBlur();
        offParentFocus();
        offParentBlur();
      };
    },
    () =>
      navigation.isFocused() || (expandedSidebar && (parent === undefined || parent.isFocused())),
  );
}

/**
 * Closes this screen after a wait. `goBack()` closes whatever is on top, and the user may have left
 * this screen by then. Not `isFocused()`: it is also false while another tab is shown.
 */
export function useCloseScreen(): () => void {
  const navigation = useNavigation();
  const { key } = useRoute();
  return () => {
    if (navigation.getState()?.routes.at(-1)?.key === key) navigation.goBack();
  };
}

/** Whether the app is in the foreground; a stream stops in the background. */
export function useAppForeground(): boolean {
  return useSyncExternalStore(onAppStateChange, () => currentAppState() !== "background");
}
