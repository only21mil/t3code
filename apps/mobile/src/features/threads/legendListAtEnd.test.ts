import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeVM from "node:vm";

import { describe, expect, it, vi } from "vite-plus/test";

import {
  THREAD_FEED_MAINTAIN_SCROLL_AT_END,
  THREAD_FEED_MAINTAIN_SCROLL_AT_END_THRESHOLD,
} from "./threadFeedEndFollow";

const require = NodeModule.createRequire(import.meta.url);

interface ListInternals {
  readonly checkAtBottom: (ctx: unknown) => void;
  readonly createInitialScrollAtEndTarget: (options: unknown) => Record<string, unknown>;
  readonly resolveInitialScrollOffset: (ctx: unknown, initialScroll: unknown) => number;
  readonly setDidLayout: (ctx: unknown) => void;
  readonly settleUserScroll: (ctx: unknown) => void;
  readonly startBootstrapInitialScrollOnMount: (ctx: unknown, options: unknown) => void;
  readonly supersedeInitialScroll: (ctx: unknown) => void;
}

// The end checks are internal to the patched bundle; expose them from the native build as seen on iOS/Android.
function loadPatchedListInternals(os: "ios" | "android" = "ios"): ListInternals {
  const webBundlePath = require.resolve("@legendapp/list/react-native");
  const bundlePath = NodePath.join(NodePath.dirname(webBundlePath), "react-native.js");
  const source = `${NodeFS.readFileSync(bundlePath, "utf8")}\nmodule.exports.internals = { checkAtBottom, createInitialScrollAtEndTarget, resolveInitialScrollOffset, setDidLayout, settleUserScroll, startBootstrapInitialScrollOnMount, supersedeInitialScroll };`;
  const inert: object = new Proxy(function () {}, {
    get: (_target, key) => (key === Symbol.toPrimitive ? () => "" : inert),
    apply: () => inert,
    construct: () => inert,
  });
  const withInertFallback = (target: object) =>
    new Proxy(target, {
      get: (object, key) => (key in object ? Reflect.get(object, key) : inert),
    });
  const reactNative = withInertFallback({ Platform: withInertFallback({ OS: os }) });
  const module = { exports: {} as { internals?: ListInternals } };
  NodeVM.compileFunction(source, ["exports", "require", "module"], { filename: bundlePath })(
    module.exports,
    (id: string) => (id === "react-native" ? reactNative : inert),
    module,
  );
  const internals = module.exports.internals;
  if (!internals) throw new Error(`list internals not found in ${bundlePath}`);
  return internals;
}

const iosInternals = loadPatchedListInternals("ios");
const androidInternals = loadPatchedListInternals("android");
const { checkAtBottom } = iosInternals;

// iPhone 17 Pro thread feed: header inset 116, composer inset 142.5, rows 693.29,
// so the end rests at -38.21 and the start at -116.
const scrollLength = 874;
const insetTop = 116;
const insetBottom = 142.5;
const contentSize = 835.79;

function createFeedList(scroll: number, rowsLength = contentSize - insetBottom) {
  const values = new Map<string, unknown>([["totalSize", rowsLength]]);
  const ctx = {
    values,
    listeners: new Map(),
    scrollAxisGap: 0,
    state: {
      queuedInitialLayout: true,
      didFinishInitialScroll: true,
      scroll,
      scrollLength,
      scheduledWork: { cancel: () => {}, has: () => false },
      props: {
        data: [{}],
        contentInset: { top: insetTop, bottom: insetBottom },
        maintainScrollAtEnd: THREAD_FEED_MAINTAIN_SCROLL_AT_END,
        maintainScrollAtEndThreshold: THREAD_FEED_MAINTAIN_SCROLL_AT_END_THRESHOLD,
        onEndReachedThreshold: 0.5,
      },
    },
  };
  return { ctx, values };
}

function isAtEnd(scroll: number, rowsLength?: number) {
  const { ctx, values } = createFeedList(scroll, rowsLength);
  checkAtBottom(ctx);
  return values.get("isAtEnd");
}

describe("patched LegendList end detection in the thread feed", () => {
  it("does not report the start edge as the end when content overflows below the header inset", () => {
    expect(isAtEnd(contentSize - scrollLength)).toBe(true);
    expect(isAtEnd(-insetTop, 758 - insetBottom), "content that exactly fits").toBe(true);

    expect(
      isAtEnd(-insetTop),
      "a feed pulled to its start edge (scroll -116) is 77.8pt from its end",
    ).toBe(false);
    expect(isAtEnd(-114), "a feed just below its start edge is 75.8pt from its end").toBe(false);
  });

  it("seeds empty initialScrollAtEnd mounts at the resting offset instead of paddingTop off", () => {
    const createEmptyMountCtx = (options: {
      readonly contentInset?: { readonly top: number; readonly bottom?: number };
      readonly initialScrollSessionKind?: "bootstrap" | "offset";
      readonly initialScrollOffset?: number;
      readonly scrollLength?: number;
    }) => {
      const values = new Map<string, unknown>([
        ["stylePaddingTop", 12],
        ["totalSize", 0],
      ]);
      const state = {
        didContainersLayout: false,
        didFinishInitialScroll: false,
        didLoad: false,
        freshDataTransitionEpoch: 0,
        initialScroll:
          options.initialScrollSessionKind === "offset"
            ? { contentOffset: options.initialScrollOffset }
            : iosInternals.createInitialScrollAtEndTarget({
                dataLength: 0,
                footerSize: 0,
                preserveForFooterLayout: false,
                stylePaddingEnd: 0,
              }),
        initialScrollSession: {
          kind: options.initialScrollSessionKind ?? "bootstrap",
        },
        isUnmounted: false,
        loadStartTime: 0,
        positions: [] as number[],
        queuedInitialLayout: false,
        scheduledWork: { cancel: () => {}, has: () => false },
        scroll: 0,
        scrollLength: options.scrollLength ?? 0,
        scrollPending: 0,
        scrollPrev: 0,
        totalSize: 0,
        props: {
          contentInset: options.contentInset,
          data: [] as unknown[],
          drawDistance: 500,
          horizontal: false,
          maintainScrollAtEnd: THREAD_FEED_MAINTAIN_SCROLL_AT_END,
          stylePaddingTop: 12,
        },
      };
      return {
        ctx: { values, listeners: new Map(), scrollAxisGap: 0, state },
        state,
      };
    };

    const iosMount = createEmptyMountCtx({
      contentInset: { top: insetTop, bottom: insetBottom },
      scrollLength: 0,
    });
    iosInternals.startBootstrapInitialScrollOnMount(iosMount.ctx, {
      initialScrollAtEnd: true,
      target: iosMount.state.initialScroll,
    });
    expect(iosMount.state.scroll).toBe(-insetTop);
    expect(iosMount.state.scrollPending).toBe(-insetTop);

    const androidMount = createEmptyMountCtx({ scrollLength });
    androidInternals.startBootstrapInitialScrollOnMount(androidMount.ctx, {
      initialScrollAtEnd: true,
      target: androidMount.state.initialScroll,
    });
    expect(androidMount.state.scroll).toBe(0);
    expect(androidMount.state.scrollPending).toBe(0);

    const offsetSession = createEmptyMountCtx({
      contentInset: { top: insetTop },
      initialScrollSessionKind: "offset",
      initialScrollOffset: 240,
    });
    expect(
      iosInternals.resolveInitialScrollOffset(offsetSession.ctx, offsetSession.state.initialScroll),
    ).toBe(240);
  });

  it("recalculates layout when superseding an empty-to-first-item bootstrap before containers lay out", () => {
    const values = new Map<string, unknown>([
      ["readyToRender", false],
      ["totalSize", 80],
    ]);
    const onReady = vi.fn();
    const state = {
      didContainersLayout: false,
      didFinishInitialScroll: false,
      didLoad: false,
      freshDataTransitionEpoch: 0,
      initialScroll: iosInternals.createInitialScrollAtEndTarget({
        dataLength: 1,
        footerSize: 0,
        preserveForFooterLayout: false,
        stylePaddingEnd: 0,
      }),
      initialScrollSession: {
        kind: "bootstrap",
        bootstrap: { passCount: 1, scroll: -insetTop },
      } as { kind: string; bootstrap?: unknown } | undefined,
      isUnmounted: false,
      loadStartTime: 0,
      queuedInitialLayout: false,
      scheduledWork: { cancel: () => {}, frame: () => {}, has: () => false },
      scroll: -insetTop,
      scrollLength,
      scrollPending: -insetTop,
      totalSize: 80,
      triggerCalculateItemsInView: vi.fn(),
      props: {
        contentInset: { top: insetTop, bottom: insetBottom },
        data: [{ id: "first-message" }],
        drawDistance: 500,
        maintainScrollAtEnd: THREAD_FEED_MAINTAIN_SCROLL_AT_END,
        maintainScrollAtEndThreshold: THREAD_FEED_MAINTAIN_SCROLL_AT_END_THRESHOLD,
        onEndReachedThreshold: 0.5,
        onReady,
      },
    };
    const ctx = { values, listeners: new Map(), scrollAxisGap: 0, state };
    state.triggerCalculateItemsInView.mockImplementation(() => {
      if (!state.initialScrollSession?.bootstrap && !state.didContainersLayout) {
        iosInternals.setDidLayout(ctx);
      }
    });

    iosInternals.supersedeInitialScroll(ctx);

    expect(state.triggerCalculateItemsInView).toHaveBeenCalledWith({
      forceFullItemPositions: true,
    });
    expect(state.didContainersLayout).toBe(true);
    expect(state.didFinishInitialScroll).toBe(true);
    expect(values.get("readyToRender")).toBe(true);
    expect(onReady).toHaveBeenCalledTimes(1);
  });
});
