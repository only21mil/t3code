import { describe, expect, it, vi } from "vite-plus/test";

import { act, render } from "../../test/render";
import { useResizableWidth } from "./useResizableWidth";

const STORAGE_KEY = "test:responsive-panel-width";

function Panel({ defaultWidth }: { defaultWidth: number }) {
  const { width, setWidth, handlers } = useResizableWidth({
    storageKey: STORAGE_KEY,
    defaultWidth,
    minWidth: 160,
    maxWidth: 560,
    edge: "left",
  });
  return (
    <>
      <button onClick={() => setWidth(350)}>{width}</button>
      <div role="separator" style={{ width: 8, height: 40 }} {...handlers} />
    </>
  );
}

describe("useResizableWidth", () => {
  it("follows a responsive default until the user saves a width", async () => {
    const previous = localStorage.getItem(STORAGE_KEY);
    localStorage.removeItem(STORAGE_KEY);
    try {
      // This hook only needs browser storage and React; no navigation is involved.
      await using screen = await render(<Panel defaultWidth={320} />, { router: false });
      expect(screen.container.textContent).toBe("320");
      await screen.rerender(<Panel defaultWidth={200} />);
      expect(screen.container.textContent).toBe("200");

      await act(() => screen.container.querySelector("button")!.click());
      await screen.rerender(<Panel defaultWidth={180} />);
      expect(screen.container.textContent).toBe("350");

      await screen.unmount();
      await using restored = await render(<Panel defaultWidth={200} />, { router: false });
      expect(restored.container.textContent).toBe("350");
    } finally {
      if (previous === null) localStorage.removeItem(STORAGE_KEY);
      else localStorage.setItem(STORAGE_KEY, previous);
    }
  });

  it("schedules and cancels drag animation frames on the handle's owning pop-out window", async () => {
    using stack = new DisposableStack();
    const frame = document.body.appendChild(document.createElement("iframe"));
    stack.defer(() => frame.remove());
    const popoutWin = frame.contentWindow as Window & typeof globalThis;
    const popoutDoc = frame.contentDocument!;
    const container = popoutDoc.body.appendChild(popoutDoc.createElement("div"));

    const mainRaf = vi.spyOn(window, "requestAnimationFrame");
    const mainCancel = vi.spyOn(window, "cancelAnimationFrame");
    stack.defer(() => {
      mainRaf.mockRestore();
      mainCancel.mockRestore();
    });
    const popoutRaf = vi.spyOn(popoutWin, "requestAnimationFrame").mockReturnValue(42);
    const popoutCancel = vi.spyOn(popoutWin, "cancelAnimationFrame").mockImplementation(() => {});

    // This hook only needs DOM pointer events and React; no navigation is involved.
    await using screen = await render(<Panel defaultWidth={320} />, { container, router: false });
    const handle = container.querySelector<HTMLElement>('[role="separator"]')!;
    vi.spyOn(handle, "setPointerCapture").mockImplementation(() => {});
    vi.spyOn(handle, "hasPointerCapture").mockReturnValue(true);
    vi.spyOn(handle, "releasePointerCapture").mockImplementation(() => {});

    mainRaf.mockClear();
    mainCancel.mockClear();
    popoutRaf.mockClear();
    popoutCancel.mockClear();

    await act(() => {
      handle.dispatchEvent(
        new popoutWin.PointerEvent("pointerdown", {
          bubbles: true,
          button: 0,
          buttons: 1,
          clientX: 300,
          pointerId: 1,
          pointerType: "mouse",
        }),
      );
      handle.dispatchEvent(
        new popoutWin.PointerEvent("pointermove", {
          bubbles: true,
          buttons: 1,
          clientX: 260,
          pointerId: 1,
          pointerType: "mouse",
        }),
      );
    });

    expect(popoutRaf).toHaveBeenCalledTimes(1);
    expect(mainRaf).not.toHaveBeenCalled();

    // Detach the pop-out iframe before unmount so doc.defaultView becomes null;
    // cancelAnimationFrame must still cancel on the pop-out view that scheduled the frame.
    frame.remove();
    await screen.unmount();

    expect(popoutCancel).toHaveBeenCalledWith(42);
    expect(mainCancel).not.toHaveBeenCalledWith(42);
  });
});
