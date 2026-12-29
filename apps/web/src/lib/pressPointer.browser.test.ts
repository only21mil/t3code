import { describe, expect, it, vi } from "vite-plus/test";
import { isPressMove, trackPenPresses } from "./pressPointer";

const mouse = { pointerId: 1, pointerType: "mouse" };
const pen = { pointerId: 2, pointerType: "pen", buttons: 1 };

describe("isPressMove", () => {
  it("ignores a pen that pressed in a thread pop-out's document", () => {
    using stack = new DisposableStack();
    const frame = document.body.appendChild(document.createElement("iframe"));
    stack.defer(() => frame.remove());
    const popout = frame.contentDocument!;
    trackPenPresses(popout);
    const event = (type: string) =>
      new PointerEvent(type, {
        ...pen,
        bubbles: true,
        buttons: type === "pointerup" ? 0 : 1,
      });

    expect(isPressMove(mouse, pen)).toBe(true);
    popout.dispatchEvent(event("pointerdown"));
    expect(isPressMove(mouse, pen)).toBe(false);
    popout.dispatchEvent(event("pointerup"));
    expect(isPressMove(mouse, pen)).toBe(true);
  });

  it("captures and releases pen moves on an element belonging to a thread pop-out window", () => {
    using stack = new DisposableStack();
    const frame = document.body.appendChild(document.createElement("iframe"));
    stack.defer(() => frame.remove());
    const popoutWin = frame.contentWindow as Window & typeof globalThis;
    const popout = frame.contentDocument!;
    const handle = popout.body.appendChild(popout.createElement("div"));
    expect(handle instanceof Element).toBe(false);

    const captured = new Set<number>([mouse.pointerId]);
    vi.spyOn(handle, "hasPointerCapture").mockImplementation((id) => captured.has(id));
    const setCapture = vi
      .spyOn(handle, "setPointerCapture")
      .mockImplementation((id) => void captured.add(id));
    const releaseCapture = vi
      .spyOn(handle, "releasePointerCapture")
      .mockImplementation((id) => void captured.delete(id));

    expect(isPressMove(mouse, { ...pen, currentTarget: handle })).toBe(true);
    expect(setCapture).toHaveBeenCalledWith(pen.pointerId);

    popout.dispatchEvent(
      new popoutWin.PointerEvent("pointerup", {
        ...mouse,
        bubbles: true,
        buttons: 0,
      }),
    );
    expect(releaseCapture).toHaveBeenCalledWith(pen.pointerId);
  });
});
