import { expect, it, vi } from "vite-plus/test";

import { setPaused, start, stop } from "./preview-stream.browser";
import type { PreviewStreamConfiguration } from "./preview-stream-document";

const configuration = {
  access: {
    httpBase: "https://environment.test/api/device-hub",
    wsBase: "wss://environment.test/api/device-hub",
    credentials: false,
    query: {},
  },
  threadId: "thread",
  tabId: "tab",
  interactive: true,
  background: "black",
  labels: {
    page: "Browser page",
    pageInput: "Browser page input",
    pictureInPictureNotReady: "Not ready",
    pictureInPictureUnavailable: "Unavailable",
  },
} satisfies PreviewStreamConfiguration;

it("marks a dynamically opened PDF as streaming before the first frame", async () => {
  vi.useFakeTimers();
  const messages: string[] = [];
  let resize: (() => void) | undefined;
  const sockets: FakeSocket[] = [];
  class FakeSocket {
    static readonly OPEN = 1;
    readonly listeners = new Map<string, Array<(event: { data?: unknown }) => void>>();
    readyState = 0;
    binaryType = "";
    constructor() {
      sockets.push(this);
    }
    addEventListener(type: string, listener: (event: { data?: unknown }) => void) {
      this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
    }
    send() {}
    close() {}
    open() {
      this.readyState = FakeSocket.OPEN;
      for (const listener of this.listeners.get("open") ?? []) listener({});
    }
  }
  class FakeResizeObserver {
    constructor(callback: () => void) {
      resize = callback;
    }
    observe() {}
    disconnect() {}
  }
  const bounds = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
    width: 320,
    height: 240,
    top: 0,
    right: 320,
    bottom: 240,
    left: 0,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  });
  const canvasContext = vi
    .spyOn(HTMLCanvasElement.prototype, "getContext")
    .mockReturnValue(null as never);
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.stubGlobal("ResizeObserver", FakeResizeObserver);
  vi.stubGlobal("ReactNativeWebView", { postMessage: (message: string) => messages.push(message) });
  try {
    start(configuration);
    resize?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(sockets).toHaveLength(1);
    sockets[0]!.open();
    const statuses = () =>
      messages
        .map((message) => JSON.parse(message))
        .filter((message) => message.type === "status")
        .map((message) => message.status);
    expect(statuses()).toEqual(["connecting"]);

    // The PDF overlay opens before the server has delivered any frame. The connected viewer
    // must leave the native Connecting state while the stream remains paused.
    setPaused(true, true);
    expect(statuses()).toEqual(["connecting", "streaming"]);
  } finally {
    stop();
    bounds.mockRestore();
    canvasContext.mockRestore();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});
