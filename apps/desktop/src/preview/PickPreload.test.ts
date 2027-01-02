import type {
  DesktopPreviewAnnotationVoiceConfig,
  PreviewAnnotationPayload,
} from "@t3tools/contracts/ipc";
import { expect, it, vi } from "vite-plus/test";

import {
  ANNOTATION_VOICE_EVENT_CHANNEL,
  ANNOTATION_VOICE_STATE_CHANNEL,
  CANCEL_PICK_CHANNEL,
  ELEMENT_PICKED_CHANNEL,
  START_PICK_CHANNEL,
} from "./GuestProtocol.ts";
import "./PickPreload.ts";

const ipcListeners = vi.hoisted(() => new Map<string, Array<(...args: unknown[]) => void>>());
const ipcSend = vi.hoisted(() => ({ calls: [] as unknown[][] }));
const pageElementContext = vi.hoisted(() => vi.fn(async (): Promise<unknown> => null));

vi.mock("electron", () => ({
  ipcRenderer: {
    on: (channel: string, listener: (...args: unknown[]) => void) => {
      ipcListeners.set(channel, [...(ipcListeners.get(channel) ?? []), listener]);
    },
    off: () => {},
    send: (...args: unknown[]) => {
      ipcSend.calls.push(args);
    },
    invoke: async () => undefined,
  },
}));

vi.mock("./PageWorldBridge.ts", () => ({ pageWorld: { elementContext: pageElementContext } }));

const startAnnotation = (voice?: DesktopPreviewAnnotationVoiceConfig): ShadowRoot => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  // jsdom has no popover API.
  HTMLElement.prototype.showPopover ??= () => {};
  HTMLElement.prototype.hidePopover ??= () => {};
  // jsdom has no adoptedStyleSheets.
  for (const target of [Document.prototype, ShadowRoot.prototype]) {
    if (!("adoptedStyleSheets" in target)) {
      Object.defineProperty(target, "adoptedStyleSheets", { value: [], writable: true });
    }
  }
  using attachShadow = vi.spyOn(Element.prototype, "attachShadow");
  for (const listener of ipcListeners.get(START_PICK_CHANNEL) ?? [])
    listener({}, undefined, false, voice);
  const shadowRoot = attachShadow.mock.results[0]?.value;
  if (!(shadowRoot instanceof ShadowRoot)) throw new Error("annotation overlay did not start");
  return shadowRoot;
};

const pickAndAttach = async (element: Element) => {
  ipcSend.calls.length = 0;
  document.elementsFromPoint = () => [element];
  using listeners = vi.spyOn(HTMLButtonElement.prototype, "addEventListener");
  const shadowRoot = startAnnotation();
  element.dispatchEvent(
    new PointerEvent("pointerdown", { button: 0, clientX: 100, clientY: 100, bubbles: true }),
  );
  const attach = Array.from(shadowRoot.querySelectorAll("button")).find(
    (button) => button.textContent === "Attach",
  );
  const listenerIndex = listeners.mock.contexts.findIndex(
    (target, index) => target === attach && listeners.mock.calls[index]?.[0] === "click",
  );
  const listener = listeners.mock.calls[listenerIndex]?.[1];
  if (!attach || typeof listener !== "function") throw new Error("Attach listener not found");
  // The DOM test environment has no native input source.
  listener.call(attach, { isTrusted: true } as MouseEvent);

  await vi.waitFor(() =>
    expect(ipcSend.calls.some(([channel]) => channel === ELEMENT_PICKED_CHANNEL)).toBe(true),
  );
  const [, annotation] =
    ipcSend.calls.find(([channel]) => channel === ELEMENT_PICKED_CHANNEL) ?? [];
  return (annotation as PreviewAnnotationPayload | undefined)?.elements[0]?.element;
};

it("restores an edited element's inline !important style when the annotation is cancelled", () => {
  const element = document.createElement("div");
  element.style.cssText = "opacity: 0.5 !important; color: red";
  document.body.append(element);
  document.elementsFromPoint = () => [element];
  const shadowRoot = startAnnotation();
  element.dispatchEvent(
    new PointerEvent("pointerdown", { button: 0, clientX: 100, clientY: 100, bubbles: true }),
  );
  const opacity = shadowRoot.querySelector<HTMLInputElement>('input[type="range"]');
  if (!opacity) throw new Error("opacity input not found");

  opacity.value = "0.2";
  opacity.dispatchEvent(new Event("input"));
  expect(element.style.getPropertyValue("opacity")).toBe("0.2");
  for (const listener of ipcListeners.get(CANCEL_PICK_CHANNEL) ?? []) listener({});

  expect(element.style.getPropertyValue("opacity")).toBe("0.5");
  expect(element.style.getPropertyPriority("opacity")).toBe("important");
  expect(element.style.getPropertyValue("color")).toBe("red");
  element.remove();
});

it("starts on pages that require Trusted Types", () => {
  using _innerHTML = vi.spyOn(Element.prototype, "innerHTML", "set").mockImplementation(() => {
    throw new TypeError("This document requires 'TrustedHTML' assignment.");
  });
  const shadowRoot = startAnnotation();

  expect(
    shadowRoot.querySelector('button[aria-label="Expand annotation editor"] svg path'),
  ).not.toBeNull();
});

it("keeps the tool while typing a tool key in the comment", () => {
  const shadowRoot = startAnnotation();
  const comment = shadowRoot.querySelector("textarea");
  if (!comment) throw new Error("comment textarea not found");

  comment.focus();
  comment.dispatchEvent(new KeyboardEvent("keydown", { key: "r", bubbles: true, composed: true }));

  expect(document.documentElement.getAttribute("data-t3code-annotation-tool")).toBe("select");
});

it("switches tools by physical key on a non-Latin layout, but not for punctuation", () => {
  startAnnotation();

  window.dispatchEvent(new KeyboardEvent("keydown", { key: ".", code: "KeyE" }));
  expect(document.documentElement.getAttribute("data-t3code-annotation-tool")).toBe("select");
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "в", code: "KeyD" }));

  expect(document.documentElement.getAttribute("data-t3code-annotation-tool")).toBe("draw");
  for (const listener of ipcListeners.get(CANCEL_PICK_CHANNEL) ?? []) listener({});
});

it("ignores tool shortcuts and Escape that are modified or owned by the input method", () => {
  ipcSend.calls.length = 0;
  startAnnotation();

  for (const guard of [
    { metaKey: true },
    { ctrlKey: true },
    { altKey: true },
    { shiftKey: true },
    { modifierAltGraph: true },
    { keyCode: 229 },
  ]) {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "r", code: "KeyR", ...guard }));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", ...guard }));
    expect(document.documentElement.getAttribute("data-t3code-annotation-tool")).toBe("select");
  }
  expect(ipcSend.calls.some(([channel]) => channel === ELEMENT_PICKED_CHANNEL)).toBe(false);

  window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
  expect(ipcSend.calls).toContainEqual([ELEMENT_PICKED_CHANNEL, null]);
});

it("cancels dictation once on a held Escape and keeps the annotation open", () => {
  using _getContext = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  using listeners = vi.spyOn(window, "addEventListener");
  startAnnotation({ sessionId: "voice-1", shortcuts: [] });
  const onKeyDown = listeners.mock.calls.find(([type]) => type === "keydown")?.[1];
  if (typeof onKeyDown !== "function") throw new Error("keydown listener not found");
  const setDictating = (dictating: boolean) => {
    for (const listener of ipcListeners.get(ANNOTATION_VOICE_STATE_CHANNEL) ?? []) {
      listener(
        {},
        {
          tabId: "tab-1",
          sessionId: "voice-1",
          available: true,
          phase: dictating ? "recording" : "idle",
          status: null,
          errorAction: null,
          preview: null,
          level: 0,
          shortcutLabel: null,
          freezesEditor: dictating,
          blocksSubmission: dictating,
          draft: null,
        },
      );
    }
  };
  // Dictation only accepts trusted events, which a script cannot dispatch.
  const pressEscape = (init: KeyboardEventInit) => {
    const event = new KeyboardEvent("keydown", { key: "Escape", ...init });
    onKeyDown.call(
      window,
      new Proxy(event, {
        get: (target, property) => {
          if (property === "isTrusted") return true;
          const value: unknown = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      }),
    );
  };

  setDictating(true);
  ipcSend.calls.length = 0;
  pressEscape({ shiftKey: true });
  pressEscape({ repeat: true });
  setDictating(false);
  pressEscape({ repeat: true });

  expect(
    ipcSend.calls.filter(([channel]) => channel === ANNOTATION_VOICE_EVENT_CHANNEL),
  ).toHaveLength(1);
  expect(document.documentElement.getAttribute("data-t3code-annotation-tool")).toBe("select");
  for (const listener of ipcListeners.get(CANCEL_PICK_CHANNEL) ?? []) listener({});
});

it("keeps only the well-typed fields of what the page reports about an element", async () => {
  pageElementContext.mockResolvedValueOnce({
    selector: { toString: () => "#object" },
    htmlPreview: "<button>Pay</button>",
    componentName: 7,
    styles: null,
    stack: [{ functionName: "Checkout", fileName: ["x"], lineNumber: "12", columnNumber: 4 }, 3],
  });
  const card = document.body.appendChild(document.createElement("div"));
  const element = await pickAndAttach(card);
  const frame = { functionName: "Checkout", fileName: null, lineNumber: null, columnNumber: 4 };
  expect(element).toMatchObject({
    selector: null,
    htmlPreview: "<button>Pay</button>",
    componentName: null,
    styles: "",
    source: frame,
    stack: [frame, { functionName: null, fileName: null, lineNumber: null, columnNumber: null }],
  });
});

it("records an opened file's markup without its asset token when element context is unavailable", async () => {
  const token = `eyJ2IjoxfQ.${"c2ln-_".repeat(7)}0`;
  using _restore = { [Symbol.dispose]: () => history.replaceState(null, "", "/") };
  history.replaceState(null, "", `/api/assets/${token}/site/index.html`);
  pageElementContext.mockResolvedValueOnce(null);
  const card = document.body.appendChild(document.createElement("img"));
  card.setAttribute("src", `${location.origin}/api/assets/${token}/site/logo.png`);
  const element = await pickAndAttach(card);
  expect(element).toMatchObject({
    htmlPreview: `<img src="${location.origin}/api/assets/site/logo.png">`,
  });
});

it("records an opened file's page without its signed asset token", async () => {
  const token = `eyJ2IjoxfQ.${"c2ln-_".repeat(7)}0`;
  using _restore = { [Symbol.dispose]: () => history.replaceState(null, "", "/") };
  history.replaceState(null, "", `/api/assets/${token}/site/index.html`);
  const asset = (path: string) => `${location.origin}/api/assets/${token}/site/${path}`;
  const frame = {
    functionName: "render",
    fileName: asset("app.js"),
    lineNumber: 1,
    columnNumber: 2,
  };
  pageElementContext.mockResolvedValueOnce({
    selector: "#card",
    htmlPreview: `<img src="${asset("logo.png")}">`,
    componentName: null,
    styles: `background-image: url("${asset("bg.png")}");`,
    stack: [frame],
  });
  const card = document.body.appendChild(document.createElement("div"));
  const element = await pickAndAttach(card);
  const [, annotation] =
    ipcSend.calls.find(([channel]) => channel === ELEMENT_PICKED_CHANNEL) ?? [];
  const page = (path: string) => `${location.origin}/api/assets/site/${path}`;
  const cleanFrame = { ...frame, fileName: page("app.js") };
  expect((annotation as PreviewAnnotationPayload).pageUrl).toBe(page("index.html"));
  expect(element).toMatchObject({
    pageUrl: page("index.html"),
    htmlPreview: `<img src="${page("logo.png")}">`,
    styles: `background-image: url("${page("bg.png")}");`,
    source: cleanFrame,
    stack: [cleanFrame],
  });
});

it("records a picked selector without the asset token CSS.escape wrote into it", async () => {
  const token = `eyJ2IjoxfQ.${"c2ln-_".repeat(7)}0`;
  const id = (path: string) => `${location.origin}/api/assets/${path}`;
  pageElementContext.mockResolvedValueOnce({
    selector: `#${CSS.escape(id(`${token}/logo.png`))} > [alt="${CSS.escape(`/api/assets/${token}/a`)}"]`,
    htmlPreview: "",
    componentName: null,
    styles: "",
    stack: [],
  });
  const card = document.body.appendChild(document.createElement("div"));
  expect((await pickAndAttach(card))?.selector).toBe(
    `#${CSS.escape(id("logo.png"))} > [alt="${CSS.escape("/api/assets/a")}"]`,
  );
});

it("keeps the hover outline on the element under the pointer when the page scrolls", () => {
  using _width = vi.spyOn(document.documentElement, "clientWidth", "get").mockReturnValue(800);
  using _height = vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(600);
  const element = document.body.appendChild(document.createElement("div"));
  let top = 200;
  element.getBoundingClientRect = () => new DOMRect(10, top, 100, 50);
  document.elementsFromPoint = () => [element];
  const shadowRoot = startAnnotation();
  element.dispatchEvent(
    new PointerEvent("pointermove", { clientX: 20, clientY: 210, bubbles: true }),
  );
  const outline = Array.from(shadowRoot.querySelectorAll<HTMLElement>("div")).find(
    (box) => box.style.transform === "translate(10px, 200px)",
  );
  if (!outline) throw new Error("hover outline not found");

  top = 80;
  window.dispatchEvent(new Event("scroll"));

  expect(outline.style.transform).toBe("translate(10px, 80px)");
  for (const listener of ipcListeners.get(CANCEL_PICK_CHANNEL) ?? []) listener({});
  element.remove();
});

it("outlines all of a hovered popup item, not just the part inside the scroll box under it", () => {
  using _width = vi.spyOn(document.documentElement, "clientWidth", "get").mockReturnValue(800);
  using _height = vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(600);
  const scroller = document.body.appendChild(document.createElement("div"));
  scroller.style.overflowX = "auto";
  scroller.style.overflowY = "auto";
  scroller.getBoundingClientRect = () => new DOMRect(40, 40, 300, 160);
  using _scrollerWidth = vi.spyOn(scroller, "clientWidth", "get").mockReturnValue(300);
  using _scrollerHeight = vi.spyOn(scroller, "clientHeight", "get").mockReturnValue(160);
  // A popover sits in the top layer, so the scroll box it is nested in no longer clips it.
  const popup = scroller.appendChild(document.createElement("div"));
  popup.setAttribute("popover", "");
  popup.style.position = "fixed";
  popup.showPopover();
  // jsdom never matches `:popover-open`; Chromium does once `showPopover()` runs.
  const matches = Element.prototype.matches;
  using _popoverOpen = vi
    .spyOn(popup, "matches")
    .mockImplementation(
      (selector: string) => selector.includes(":popover-open") || matches.call(popup, selector),
    );
  popup.getBoundingClientRect = () => new DOMRect(0, 0, 340, 60);
  const item = popup.appendChild(document.createElement("label"));
  item.getBoundingClientRect = () => new DOMRect(10, 10, 320, 40);
  document.elementsFromPoint = () => [item, popup, scroller];
  const shadowRoot = startAnnotation();

  item.dispatchEvent(new PointerEvent("pointermove", { clientX: 20, clientY: 20, bubbles: true }));

  const outlines = Array.from(shadowRoot.querySelectorAll<HTMLElement>("div")).filter(
    (box) => box.style.display === "block" && box.style.transform.startsWith("translate("),
  );
  expect(outlines.map((box) => [box.style.transform, box.style.width, box.style.height])).toEqual([
    ["translate(10px, 10px)", "320px", "40px"],
  ]);
  for (const listener of ipcListeners.get(CANCEL_PICK_CHANNEL) ?? []) listener({});
  scroller.remove();
});

it("still clips a hovered item in a fixed menu to the transformed container that holds it", () => {
  using _width = vi.spyOn(document.documentElement, "clientWidth", "get").mockReturnValue(800);
  using _height = vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(600);
  // A transform makes the container the fixed menu's containing block, so it still clips the menu.
  const container = document.body.appendChild(document.createElement("div"));
  container.style.overflowX = "hidden";
  container.style.overflowY = "hidden";
  container.style.transform = "translateZ(0)";
  container.getBoundingClientRect = () => new DOMRect(0, 0, 200, 100);
  using _containerWidth = vi.spyOn(container, "clientWidth", "get").mockReturnValue(200);
  using _containerHeight = vi.spyOn(container, "clientHeight", "get").mockReturnValue(100);
  const menu = container.appendChild(document.createElement("div"));
  menu.style.position = "fixed";
  menu.getBoundingClientRect = () => new DOMRect(150, 10, 120, 40);
  const item = menu.appendChild(document.createElement("div"));
  item.getBoundingClientRect = () => new DOMRect(150, 10, 120, 40);
  document.elementsFromPoint = () => [item, menu, container];
  const shadowRoot = startAnnotation();

  item.dispatchEvent(new PointerEvent("pointermove", { clientX: 175, clientY: 25, bubbles: true }));

  const outlines = Array.from(shadowRoot.querySelectorAll<HTMLElement>("div")).filter(
    (box) => box.style.display === "block" && box.style.transform.startsWith("translate("),
  );
  expect(outlines.map((box) => [box.style.transform, box.style.width, box.style.height])).toEqual([
    ["translate(150px, 10px)", "50px", "40px"],
  ]);
  for (const listener of ipcListeners.get(CANCEL_PICK_CHANNEL) ?? []) listener({});
  container.remove();
});

it("outlines a hovered element inside a display:contents wrapper that sets overflow", () => {
  using _width = vi.spyOn(document.documentElement, "clientWidth", "get").mockReturnValue(800);
  using _height = vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(600);
  // SvelteKit wraps the app in `<div style="display: contents">`. That box does not exist, so it
  // reports a zero rect, yet its computed overflow still says hidden.
  const wrapper = document.body.appendChild(document.createElement("div"));
  wrapper.style.display = "contents";
  wrapper.style.overflowX = "hidden";
  wrapper.style.overflowY = "hidden";
  wrapper.getBoundingClientRect = () => new DOMRect(0, 0, 0, 0);
  using _wrapperWidth = vi.spyOn(wrapper, "clientWidth", "get").mockReturnValue(0);
  using _wrapperHeight = vi.spyOn(wrapper, "clientHeight", "get").mockReturnValue(0);
  const item = wrapper.appendChild(document.createElement("button"));
  item.getBoundingClientRect = () => new DOMRect(100, 200, 128, 42);
  document.elementsFromPoint = () => [item, wrapper];
  const shadowRoot = startAnnotation();

  item.dispatchEvent(
    new PointerEvent("pointermove", { clientX: 120, clientY: 220, bubbles: true }),
  );

  const outlines = Array.from(shadowRoot.querySelectorAll<HTMLElement>("div")).filter(
    (box) => box.style.display === "block" && box.style.transform.startsWith("translate("),
  );
  expect(outlines.map((box) => [box.style.transform, box.style.width, box.style.height])).toEqual([
    ["translate(100px, 200px)", "128px", "42px"],
  ]);
  for (const listener of ipcListeners.get(CANCEL_PICK_CHANNEL) ?? []) listener({});
  wrapper.remove();
});

it("erases a region under a selected element that is scrolled out of view", () => {
  const container = document.body.appendChild(document.createElement("div"));
  let itemTop = 120;
  const item = container.appendChild(document.createElement("button"));
  item.getBoundingClientRect = () => new DOMRect(10, itemTop, 100, 80);
  document.elementsFromPoint = () => [item, container];
  const shadowRoot = startAnnotation();
  const press = (clientX: number, clientY: number) =>
    item.dispatchEvent(
      new PointerEvent("pointerdown", { button: 0, clientX, clientY, bubbles: true }),
    );
  press(20, 140);

  itemTop = 20;
  document.elementsFromPoint = () => [container];
  window.dispatchEvent(new Event("scroll"));
  // The region overlaps the hidden button but not its center, so drawing it selects nothing.
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "r", code: "KeyR" }));
  press(10, 20);
  window.dispatchEvent(new PointerEvent("pointerup", { button: 0, clientX: 110, clientY: 50 }));
  expect(shadowRoot.querySelector("[data-region-id]")).not.toBeNull();

  window.dispatchEvent(new KeyboardEvent("keydown", { key: "e", code: "KeyE" }));
  press(50, 35);

  expect(shadowRoot.querySelector("[data-region-id]")).toBeNull();
  for (const listener of ipcListeners.get(CANCEL_PICK_CHANNEL) ?? []) listener({});
  container.remove();
});

it("creates a region instead of marquee-selecting elements clipped by overflow", () => {
  using _width = vi.spyOn(document.documentElement, "clientWidth", "get").mockReturnValue(800);
  using _height = vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(600);
  const container = document.body.appendChild(document.createElement("div"));
  container.style.overflowX = "hidden";
  container.style.overflowY = "hidden";
  container.getBoundingClientRect = () => new DOMRect(0, 0, 200, 100);
  using _containerWidth = vi.spyOn(container, "clientWidth", "get").mockReturnValue(200);
  using _containerHeight = vi.spyOn(container, "clientHeight", "get").mockReturnValue(100);
  const hiddenButton = container.appendChild(document.createElement("button"));
  hiddenButton.getBoundingClientRect = () => new DOMRect(10, 120, 100, 60);
  const partialButton = container.appendChild(document.createElement("button"));
  partialButton.getBoundingClientRect = () => new DOMRect(10, 40, 100, 140);
  const shadowRoot = startAnnotation();
  const drag = (x1: number, y1: number, x2: number, y2: number) => {
    container.dispatchEvent(
      new PointerEvent("pointerdown", { button: 0, clientX: x1, clientY: y1, bubbles: true }),
    );
    window.dispatchEvent(new PointerEvent("pointerup", { button: 0, clientX: x2, clientY: y2 }));
  };

  window.dispatchEvent(new KeyboardEvent("keydown", { key: "r", code: "KeyR" }));
  // Covers the hidden button's raw center (60, 150) outside the container.
  drag(20, 120, 100, 180);
  // Covers the partially clipped button's raw center (60, 110) outside the container.
  drag(20, 102, 100, 140);
  expect(shadowRoot.querySelectorAll("[data-region-id]")).toHaveLength(2);

  // Covers the partially clipped button's visible center (60, 70) inside the container.
  drag(20, 45, 100, 95);
  expect(shadowRoot.textContent).toContain("button");

  for (const listener of ipcListeners.get(CANCEL_PICK_CHANNEL) ?? []) listener({});
  container.remove();
});

it("marquee-selects visible elements inside fixed, escaped-absolute, inline, and scaled overflow ancestors", () => {
  using _width = vi.spyOn(document.documentElement, "clientWidth", "get").mockReturnValue(800);
  using _height = vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(600);
  const root = document.body.appendChild(document.createElement("div"));

  // Non-portaled fixed dialog under an overflow:hidden parent.
  const fixedHost = root.appendChild(document.createElement("div"));
  fixedHost.style.overflowX = "hidden";
  fixedHost.style.overflowY = "hidden";
  fixedHost.getBoundingClientRect = () => new DOMRect(0, 0, 200, 60);
  using _fixedHostWidth = vi.spyOn(fixedHost, "clientWidth", "get").mockReturnValue(200);
  using _fixedHostHeight = vi.spyOn(fixedHost, "clientHeight", "get").mockReturnValue(60);
  const fixedDialog = fixedHost.appendChild(document.createElement("div"));
  fixedDialog.style.position = "fixed";
  fixedDialog.getBoundingClientRect = () => new DOMRect(300, 200, 200, 100);
  const fixedButton = fixedDialog.appendChild(document.createElement("button"));
  fixedButton.id = "fixed-btn";
  fixedButton.getBoundingClientRect = () => new DOMRect(310, 210, 98, 21);

  // Absolute button escaping a static overflow:hidden wrapper inside a positioned outer box.
  const positionedOuter = root.appendChild(document.createElement("div"));
  positionedOuter.style.position = "relative";
  positionedOuter.getBoundingClientRect = () => new DOMRect(0, 100, 200, 200);
  const staticClip = positionedOuter.appendChild(document.createElement("div"));
  staticClip.style.overflowX = "hidden";
  staticClip.style.overflowY = "hidden";
  staticClip.getBoundingClientRect = () => new DOMRect(0, 100, 200, 100);
  using _staticClipWidth = vi.spyOn(staticClip, "clientWidth", "get").mockReturnValue(200);
  using _staticClipHeight = vi.spyOn(staticClip, "clientHeight", "get").mockReturnValue(100);
  const absoluteButton = staticClip.appendChild(document.createElement("button"));
  absoluteButton.id = "abs-btn";
  absoluteButton.style.position = "absolute";
  absoluteButton.getBoundingClientRect = () => new DOMRect(20, 240, 80, 30);

  // Inline ancestor with overflow:hidden (clientWidth/clientHeight are 0).
  const inlineWrapper = root.appendChild(document.createElement("span"));
  inlineWrapper.style.overflowX = "hidden";
  inlineWrapper.style.overflowY = "hidden";
  inlineWrapper.getBoundingClientRect = () => new DOMRect(40, 350, 74, 17);
  using _inlineWidth = vi.spyOn(inlineWrapper, "clientWidth", "get").mockReturnValue(0);
  using _inlineHeight = vi.spyOn(inlineWrapper, "clientHeight", "get").mockReturnValue(0);
  const inlineChild = inlineWrapper.appendChild(document.createElement("b"));
  inlineChild.id = "inline-text";
  inlineChild.getBoundingClientRect = () => new DOMRect(40, 350, 74, 17);

  // Scaled overflow:hidden container whose viewport bounds are 2x its layout size.
  const scaledClip = root.appendChild(document.createElement("div"));
  scaledClip.style.overflowX = "hidden";
  scaledClip.style.overflowY = "hidden";
  scaledClip.style.transform = "scale(2)";
  scaledClip.getBoundingClientRect = () => new DOMRect(0, 100, 400, 200);
  using _scaledOffsetWidth = vi.spyOn(scaledClip, "offsetWidth", "get").mockReturnValue(200);
  using _scaledOffsetHeight = vi.spyOn(scaledClip, "offsetHeight", "get").mockReturnValue(100);
  using _scaledClientWidth = vi.spyOn(scaledClip, "clientWidth", "get").mockReturnValue(200);
  using _scaledClientHeight = vi.spyOn(scaledClip, "clientHeight", "get").mockReturnValue(100);
  const scaledButton = scaledClip.appendChild(document.createElement("button"));
  scaledButton.id = "scaled-btn";
  scaledButton.getBoundingClientRect = () => new DOMRect(260, 140, 80, 40);

  // Scaled <svg> (display:block, overflow:hidden) with unscaled clientWidth/clientHeight.
  const scaledSvgHost = root.appendChild(document.createElement("div"));
  scaledSvgHost.style.transform = "scale(2)";
  scaledSvgHost.getBoundingClientRect = () => new DOMRect(0, 400, 400, 200);
  const scaledSvg = scaledSvgHost.appendChild(
    document.createElementNS("http://www.w3.org/2000/svg", "svg"),
  );
  scaledSvg.style.display = "block";
  scaledSvg.style.overflowX = "hidden";
  scaledSvg.style.overflowY = "hidden";
  scaledSvg.getBoundingClientRect = () => new DOMRect(0, 400, 400, 200);
  using _scaledSvgClientWidth = vi.spyOn(scaledSvg, "clientWidth", "get").mockReturnValue(200);
  using _scaledSvgClientHeight = vi.spyOn(scaledSvg, "clientHeight", "get").mockReturnValue(100);
  const scaledRect = scaledSvg.appendChild(
    document.createElementNS("http://www.w3.org/2000/svg", "rect"),
  );
  scaledRect.id = "scaled-rect";
  scaledRect.getBoundingClientRect = () => new DOMRect(260, 440, 80, 40);

  const shadowRoot = startAnnotation();
  const drag = (x1: number, y1: number, x2: number, y2: number) => {
    root.dispatchEvent(
      new PointerEvent("pointerdown", { button: 0, clientX: x1, clientY: y1, bubbles: true }),
    );
    window.dispatchEvent(new PointerEvent("pointerup", { button: 0, clientX: x2, clientY: y2 }));
  };

  window.dispatchEvent(new KeyboardEvent("keydown", { key: "r", code: "KeyR" }));
  drag(305, 205, 415, 235);
  drag(30, 245, 90, 265);
  drag(35, 345, 120, 375);
  drag(280, 150, 320, 170);
  drag(255, 435, 345, 485);

  expect(shadowRoot.querySelectorAll("[data-region-id]")).toHaveLength(0);
  expect(shadowRoot.textContent).toContain("button#fixed-btn");
  expect(shadowRoot.textContent).toContain("button#abs-btn");
  expect(shadowRoot.textContent).toContain("b#inline-text");
  expect(shadowRoot.textContent).toContain("button#scaled-btn");
  expect(shadowRoot.textContent).toContain("rect#scaled-rect");

  for (const listener of ipcListeners.get(CANCEL_PICK_CHANNEL) ?? []) listener({});
  root.remove();
});

it("clips inline outer svg children for hover outlines and marquee selection", () => {
  using _width = vi.spyOn(document.documentElement, "clientWidth", "get").mockReturnValue(800);
  using _height = vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(600);
  const svg = document.body.appendChild(
    document.createElementNS("http://www.w3.org/2000/svg", "svg"),
  );
  svg.style.display = "inline";
  svg.style.overflowX = "hidden";
  svg.style.overflowY = "hidden";
  svg.getBoundingClientRect = () => new DOMRect(0, 0, 100, 100);
  using _svgWidth = vi.spyOn(svg, "clientWidth", "get").mockReturnValue(100);
  using _svgHeight = vi.spyOn(svg, "clientHeight", "get").mockReturnValue(100);
  const clippedRect = svg.appendChild(
    document.createElementNS("http://www.w3.org/2000/svg", "rect"),
  );
  clippedRect.getBoundingClientRect = () => new DOMRect(50, 20, 400, 40);
  const outsideRect = svg.appendChild(
    document.createElementNS("http://www.w3.org/2000/svg", "rect"),
  );
  outsideRect.getBoundingClientRect = () => new DOMRect(150, 20, 40, 40);
  document.elementsFromPoint = () => [clippedRect, svg];

  const shadowRoot = startAnnotation();
  clippedRect.dispatchEvent(
    new PointerEvent("pointermove", { clientX: 60, clientY: 30, bubbles: true }),
  );
  const outlines = Array.from(shadowRoot.querySelectorAll<HTMLElement>("div")).filter(
    (box) => box.style.display === "block" && box.style.transform.startsWith("translate("),
  );
  expect(outlines.map((box) => [box.style.transform, box.style.width, box.style.height])).toEqual([
    ["translate(50px, 20px)", "50px", "40px"],
  ]);

  window.dispatchEvent(new KeyboardEvent("keydown", { key: "r", code: "KeyR" }));
  svg.dispatchEvent(
    new PointerEvent("pointerdown", { button: 0, clientX: 140, clientY: 10, bubbles: true }),
  );
  window.dispatchEvent(new PointerEvent("pointerup", { button: 0, clientX: 200, clientY: 70 }));
  expect(shadowRoot.querySelectorAll("[data-region-id]")).toHaveLength(1);

  for (const listener of ipcListeners.get(CANCEL_PICK_CHANNEL) ?? []) listener({});
  svg.remove();
});

it("marquee-selects visible buttons and rejects clipped ones inside mirrored overflow containers", () => {
  using _width = vi.spyOn(document.documentElement, "clientWidth", "get").mockReturnValue(800);
  using _height = vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(600);
  const root = document.body.appendChild(document.createElement("div"));

  const makeMirroredCase = (
    top: number,
    id: string,
    style: Partial<CSSStyleDeclaration>,
    parentStyle?: Partial<CSSStyleDeclaration>,
  ) => {
    const outer = root.appendChild(document.createElement("div"));
    if (parentStyle) Object.assign(outer.style, parentStyle);
    const clip = outer.appendChild(document.createElement("div"));
    clip.style.overflowX = "hidden";
    clip.style.overflowY = "hidden";
    Object.assign(clip.style, style);
    clip.getBoundingClientRect = () => new DOMRect(300, top, 232, 100);
    vi.spyOn(clip, "offsetWidth", "get").mockReturnValue(232);
    vi.spyOn(clip, "offsetHeight", "get").mockReturnValue(100);
    vi.spyOn(clip, "clientLeft", "get").mockReturnValue(32);
    vi.spyOn(clip, "clientTop", "get").mockReturnValue(0);
    vi.spyOn(clip, "clientWidth", "get").mockReturnValue(200);
    vi.spyOn(clip, "clientHeight", "get").mockReturnValue(100);
    const visible = clip.appendChild(document.createElement("button"));
    visible.id = `${id}-visible`;
    visible.getBoundingClientRect = () => new DOMRect(304, top + 20, 24, 24);
    const clipped = clip.appendChild(document.createElement("button"));
    clipped.id = `${id}-clipped`;
    clipped.getBoundingClientRect = () => new DOMRect(504, top + 20, 24, 24);
  };

  makeMirroredCase(100, "self", { transform: "scaleX(-1)" });
  makeMirroredCase(250, "parent", {}, { transform: "scaleX(-1)" });
  makeMirroredCase(400, "scale", { scale: "-1 1" });
  makeMirroredCase(500, "rotate", { rotate: "180deg" });

  const shadowRoot = startAnnotation();
  const drag = (x1: number, y1: number, x2: number, y2: number) => {
    root.dispatchEvent(
      new PointerEvent("pointerdown", { button: 0, clientX: x1, clientY: y1, bubbles: true }),
    );
    window.dispatchEvent(new PointerEvent("pointerup", { button: 0, clientX: x2, clientY: y2 }));
  };

  window.dispatchEvent(new KeyboardEvent("keydown", { key: "r", code: "KeyR" }));
  for (const top of [100, 250, 400, 500]) {
    drag(302, top + 18, 330, top + 46);
    drag(502, top + 18, 530, top + 46);
  }

  expect(shadowRoot.querySelectorAll("[data-region-id]")).toHaveLength(4);
  for (const id of ["self", "parent", "scale", "rotate"]) {
    expect(shadowRoot.textContent).toContain(`button#${id}-visible`);
    expect(shadowRoot.textContent).not.toContain(`button#${id}-clipped`);
  }

  for (const listener of ipcListeners.get(CANCEL_PICK_CHANNEL) ?? []) listener({});
  root.remove();
});
