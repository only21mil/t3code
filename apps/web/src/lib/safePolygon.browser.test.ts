import { describe, expect, it, vi } from "vite-plus/test";

import { trackSafePolygon } from "./safePolygon";

const refRect = { left: 20, right: 220, top: 100, bottom: 140, width: 200, height: 40 };
const rightPopup = { left: 224, right: 544, top: 100, bottom: 320, width: 320, height: 220 };

function createPopoutPair() {
  const frame = document.body.appendChild(document.createElement("iframe"));
  const popoutWin = frame.contentWindow as Window & typeof globalThis;
  const popoutDoc = frame.contentDocument!;
  const reference = popoutDoc.body.appendChild(popoutDoc.createElement("button"));
  const floating = popoutDoc.body.appendChild(popoutDoc.createElement("div"));
  const floatingChild = floating.appendChild(popoutDoc.createElement("span"));
  vi.spyOn(reference, "getBoundingClientRect").mockReturnValue(new DOMRect(20, 100, 200, 40));
  vi.spyOn(floating, "getBoundingClientRect").mockReturnValue(new DOMRect(224, 100, 320, 220));
  return {
    frame,
    popoutWin,
    popoutDoc,
    reference,
    floating,
    floatingChild,
    [Symbol.dispose]() {
      frame.remove();
    },
  };
}

describe("trackSafePolygon in a pop-out window", () => {
  it("lands when leave or move events target a node from the pop-out window's realm", () => {
    using popout = createPopoutPair();
    expect(popout.floatingChild instanceof Node).toBe(false);

    const onLandLeave = vi.fn();
    const onCloseLeave = vi.fn();
    const leaveTracker = trackSafePolygon({
      reference: popout.reference,
      referenceRect: refRect,
      floating: popout.floating,
      side: "right",
      origin: { x: 180, y: 141 },
      leaveEvent: {
        type: "mouseleave",
        clientX: 250,
        clientY: 150,
        target: popout.reference,
        relatedTarget: popout.floatingChild,
      },
      onLand: onLandLeave,
      onClose: onCloseLeave,
    });
    expect(leaveTracker.active).toBe(false);
    expect(onLandLeave).toHaveBeenCalledTimes(1);
    expect(onCloseLeave).not.toHaveBeenCalled();

    const onLandMove = vi.fn();
    const onCloseMove = vi.fn();
    const moveTracker = trackSafePolygon({
      reference: popout.reference,
      referenceRect: refRect,
      floating: popout.floating,
      side: "right",
      origin: { x: 180, y: 141 },
      leaveEvent: {
        type: "pointerleave",
        clientX: 200,
        clientY: 200,
        target: popout.reference,
        relatedTarget: popout.popoutDoc.body,
      },
      onLand: onLandMove,
      onClose: onCloseMove,
    });
    expect(moveTracker.active).toBe(true);

    popout.floatingChild.dispatchEvent(
      new popout.popoutWin.PointerEvent("pointermove", {
        bubbles: true,
        clientX: rightPopup.left + 10,
        clientY: rightPopup.top + 10,
      }),
    );
    expect(onLandMove).toHaveBeenCalledTimes(1);
    expect(onCloseMove).not.toHaveBeenCalled();
  });

  it("schedules and clears idle close timers on the owning pop-out window", () => {
    using popout = createPopoutPair();
    using mainSetTimeout = vi.spyOn(window, "setTimeout");
    using mainClearTimeout = vi.spyOn(window, "clearTimeout");
    const popoutSetTimeout = vi
      .spyOn(popout.popoutWin, "setTimeout")
      .mockReturnValue(77 as unknown as ReturnType<typeof setTimeout>);
    const popoutClearTimeout = vi
      .spyOn(popout.popoutWin, "clearTimeout")
      .mockImplementation(() => {});

    mainSetTimeout.mockClear();
    mainClearTimeout.mockClear();

    const onClose = vi.fn();
    const tracker = trackSafePolygon({
      reference: popout.reference,
      referenceRect: refRect,
      floating: popout.floating,
      side: "right",
      origin: { x: 180, y: 141 },
      leaveEvent: {
        type: "pointerleave",
        clientX: 200,
        clientY: 200,
        target: popout.reference,
        relatedTarget: popout.popoutDoc.body,
      },
      onClose,
    });

    expect(popoutSetTimeout).toHaveBeenCalledTimes(1);
    expect(mainSetTimeout).not.toHaveBeenCalled();

    // Detach the pop-out iframe before stopping so doc.defaultView becomes null;
    // clearTimeout must still clear on the pop-out view that scheduled the timer.
    popout.frame.remove();
    tracker.stop();
    expect(popoutClearTimeout).toHaveBeenCalledWith(77);
    expect(mainClearTimeout).not.toHaveBeenCalledWith(77);
    expect(onClose).not.toHaveBeenCalled();
  });
});
