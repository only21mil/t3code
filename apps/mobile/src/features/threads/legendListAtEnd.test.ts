import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeVM from "node:vm";

import { describe, expect, it } from "vite-plus/test";

import {
  THREAD_FEED_MAINTAIN_SCROLL_AT_END,
  THREAD_FEED_MAINTAIN_SCROLL_AT_END_THRESHOLD,
} from "./threadFeedEndFollow";

const require = NodeModule.createRequire(import.meta.url);

interface ListInternals {
  readonly checkAtBottom: (ctx: unknown) => void;
  readonly prepareMVCP: (
    ctx: unknown,
    dataChanged: boolean,
    adjustmentSource: string,
  ) => (() => void) | undefined;
  readonly settleUserScroll: (ctx: unknown) => void;
}

// The end checks are internal to the patched bundle; expose them from the native build as seen on iOS.
function loadPatchedListInternals(): ListInternals {
  const webBundlePath = require.resolve("@legendapp/list/react-native");
  const bundlePath = NodePath.join(NodePath.dirname(webBundlePath), "react-native.js");
  const source = `${NodeFS.readFileSync(bundlePath, "utf8")}\nmodule.exports.internals = { checkAtBottom, prepareMVCP, settleUserScroll };`;
  const inert: object = new Proxy(function () {}, {
    get: (_target, key) => (key === Symbol.toPrimitive ? () => "" : inert),
    apply: () => inert,
    construct: () => inert,
  });
  const withInertFallback = (target: object) =>
    new Proxy(target, {
      get: (object, key) => (key in object ? Reflect.get(object, key) : inert),
    });
  const reactNative = withInertFallback({ Platform: withInertFallback({ OS: "ios" }) });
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

const { checkAtBottom, prepareMVCP } = loadPatchedListInternals();

interface MVCPHarness {
  readonly ctx: unknown;
  readonly state: {
    positions: number[];
    scroll: number;
    visibleContentAnchor?: { key: string; offset: number; sizeOnly?: boolean };
  };
  readonly values: Map<string, unknown>;
  readonly adjustments: number[];
}

function createMVCPHarness({
  data,
  previousIds,
  initialPositions,
  initialScroll,
  totalSize,
}: {
  data: readonly string[];
  previousIds: readonly string[];
  initialPositions: readonly number[];
  initialScroll: number;
  totalSize: number;
}): MVCPHarness {
  const adjustments: number[] = [];
  const state = {
    didContainersLayout: true,
    didFinishInitialScroll: true,
    idsInView: [data[0]],
    indexByKey: new Map(data.map((id, index) => [id, index])),
    previousIndexByKey: new Map(previousIds.map((id, index) => [id, index])),
    isDragging: false,
    positions: [...initialPositions],
    props: {
      data: data.map((id) => ({ id })),
      keyExtractor: (item: { id: string }) => item.id,
      maintainScrollAtEnd: { animated: false, onDataChange: true, onItemLayout: true },
      maintainVisibleContentPosition: { data: true, size: true },
    },
    refScroller: { current: undefined },
    scroll: initialScroll,
    scrollAdjustHandler: { requestAdjust: (delta: number) => adjustments.push(delta) },
    scrollLength: 300,
    scheduledWork: { cancel: () => {}, has: () => false, timeout: () => {} },
  };
  const values = new Map<string, unknown>([
    ["isFollowingEnd", true],
    ["readyToRender", true],
    ["totalSize", totalSize],
  ]);
  return { ctx: { scrollAxisGap: 0, state, values }, state, values, adjustments };
}

function runMVCPSequence(
  harness: MVCPHarness,
  steps: readonly {
    readonly dataChanged: boolean;
    readonly adjustmentSource: string;
    readonly totalSize: number;
    readonly positions: readonly number[];
  }[],
) {
  for (const step of steps) {
    const finishMVCP = prepareMVCP(harness.ctx, step.dataChanged, step.adjustmentSource);
    expect(finishMVCP).toBeTypeOf("function");
    harness.values.set("totalSize", step.totalSize);
    harness.state.positions.splice(0, harness.state.positions.length, ...step.positions);
    finishMVCP?.();
  }
}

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

  it.each([
    {
      name: "Working-row removal followed by a reply row",
      harness: {
        data: ["reply"],
        previousIds: ["working", "reply"],
        initialPositions: [120, 200],
        initialScroll: 100,
        totalSize: 500,
      },
      steps: [
        { dataChanged: true, adjustmentSource: "data", totalSize: 500, positions: [120, 200] },
        {
          dataChanged: false,
          adjustmentSource: "item-size",
          totalSize: 540,
          positions: [150, 200],
        },
      ],
      expectedAdjustments: [100, 40],
      expectedEnd: 240,
    },
    {
      name: "streaming growth of the last reply",
      harness: {
        data: ["reply"],
        previousIds: ["reply"],
        initialPositions: [300],
        initialScroll: 200,
        totalSize: 500,
      },
      steps: [
        { dataChanged: true, adjustmentSource: "data", totalSize: 500, positions: [300] },
        { dataChanged: false, adjustmentSource: "item-size", totalSize: 540, positions: [335] },
      ],
      expectedAdjustments: [40],
      expectedEnd: 240,
    },
  ])(
    "uses one end correction for $name",
    ({ harness: config, steps, expectedAdjustments, expectedEnd }) => {
      const harness = createMVCPHarness(config);
      runMVCPSequence(harness, steps);

      expect(harness.adjustments).toEqual(expectedAdjustments);
      expect(harness.state.scroll).toBe(expectedEnd);
    },
  );

  it("keeps an explicit visible anchor in control of item-size correction", () => {
    const harness = createMVCPHarness({
      data: ["row"],
      previousIds: ["row"],
      initialPositions: [100],
      initialScroll: 100,
      totalSize: 500,
    });
    harness.state.visibleContentAnchor = { key: "row", offset: 0 };

    const finishMVCP = prepareMVCP(harness.ctx, false, "item-size");
    expect(finishMVCP).toBeTypeOf("function");
    harness.state.positions[0] = 120;
    finishMVCP?.();

    expect(harness.adjustments).toEqual([20]);
    expect(harness.state.scroll).toBe(120);
  });
});
