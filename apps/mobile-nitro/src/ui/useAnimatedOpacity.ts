import { SYNC_DIM_TRANSITION_MS } from "@t3tools/client-runtime/state/thread-status";
import { AnimationCurve, type ViewRef } from "nitro-ui-renderer";
import { type RefCallback, useCallback, useLayoutEffect, useRef } from "react";

import { reducesMotion } from "./uikit.ts";

type ActiveAnimator = ReturnType<ViewRef["animate"]>;

const TRANSITION_SECONDS = SYNC_DIM_TRANSITION_MS / 1000;

interface AnimatedOpacityState {
  view: ViewRef;
  itemKey: string;
  opacity: number;
  animator: ActiveAnimator | null;
}

function stopAnimatedOpacity(stateRef: { current: AnimatedOpacityState | null }) {
  stateRef.current?.animator?.stopAnimation(true);
  stateRef.current = null;
}

/**
 * Eases opacity changes on a NitroUI view without flashing on mount, view remount, or cell recycle.
 * Callers must omit `opacity` from the view's `style` prop so React updates do not overwrite it.
 */
export function useAnimatedOpacity(itemKey: string, targetOpacity: number): RefCallback<ViewRef> {
  const viewRef = useRef<ViewRef | null>(null);
  const committedRef = useRef<{ itemKey: string; targetOpacity: number } | null>(null);
  const stateRef = useRef<AnimatedOpacityState | null>(null);

  useLayoutEffect(() => {
    committedRef.current = { itemKey, targetOpacity };
    const view = viewRef.current;
    if (view === null) {
      stopAnimatedOpacity(stateRef);
      return;
    }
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
  });

  return useCallback((view: ViewRef | null) => {
    viewRef.current = view;
    if (view === null) {
      stopAnimatedOpacity(stateRef);
      return;
    }
    // Restore the last committed opacity if a descendant remounted this View without re-rendering
    // the caller; a caller re-render reconciles immediately afterward in useLayoutEffect.
    if (committedRef.current !== null) {
      view.opacity = committedRef.current.targetOpacity;
    }
    return () => {
      if (viewRef.current === view) {
        viewRef.current = null;
      }
      if (stateRef.current?.view === view) {
        stopAnimatedOpacity(stateRef);
      }
    };
  }, []);
}
