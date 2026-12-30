import { SYNC_DIM_TRANSITION_MS } from "@t3tools/client-runtime/state/thread-status";
import { AnimationCurve, type ViewRef } from "nitro-ui-renderer";
import { type RefObject, useEffect, useLayoutEffect, useRef } from "react";

import { reducesMotion } from "./uikit.ts";

type ActiveAnimator = ReturnType<ViewRef["animate"]>;

const TRANSITION_SECONDS = SYNC_DIM_TRANSITION_MS / 1000;

/**
 * Eases opacity changes on a NitroUI view without flashing on mount or cell recycle.
 * Callers must omit `opacity` from the view's `style` prop so React updates do not overwrite it.
 */
export function useAnimatedOpacity(
  viewRef: RefObject<ViewRef | null>,
  itemKey: string,
  targetOpacity: number,
) {
  const stateRef = useRef<{
    view: ViewRef;
    itemKey: string;
    opacity: number;
    animator: ActiveAnimator | null;
  } | null>(null);

  useLayoutEffect(() => {
    const view = viewRef.current;
    if (view === null) return;
    const previous = stateRef.current;
    if (previous === null || previous.view !== view || previous.itemKey !== itemKey) {
      previous?.animator?.stopAnimation(true);
      view.opacity = targetOpacity;
      stateRef.current = { view, itemKey, opacity: targetOpacity, animator: null };
      return;
    }
    if (previous.opacity === targetOpacity) return;
    previous.animator?.stopAnimation(true);
    if (reducesMotion()) {
      view.opacity = targetOpacity;
      stateRef.current = { view, itemKey, opacity: targetOpacity, animator: null };
      return;
    }
    const animator = view.animate(TRANSITION_SECONDS, AnimationCurve.EaseOut, () => {
      view.opacity = targetOpacity;
    });
    animator.startAnimation();
    stateRef.current = { view, itemKey, opacity: targetOpacity, animator };
  }, [viewRef, itemKey, targetOpacity]);

  useEffect(
    () => () => {
      stateRef.current?.animator?.stopAnimation(true);
      stateRef.current = null;
    },
    [],
  );
}
