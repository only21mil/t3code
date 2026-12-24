import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { DiffFileLoadingBoundary } from "./DiffFileLoadingBoundary";

function stubIntersectionObserver() {
  let observeCount = 0;
  let observedRoot: Element | Document | null = null;
  // Like the real observer, every observe() reports the target's current state; this boundary
  // is in range only when the nested diff scroller is used as the root.
  class InRangeIntersectionObserver {
    constructor(
      readonly callback: IntersectionObserverCallback,
      readonly options: IntersectionObserverInit = {},
    ) {}
    observe(target: Element) {
      observeCount += 1;
      observedRoot = this.options.root ?? null;
      this.callback(
        [
          {
            target,
            isIntersecting: this.options.root === target.closest(".diff-render-surface"),
          } as IntersectionObserverEntry,
        ],
        this as unknown as IntersectionObserver,
      );
    }
    unobserve() {}
    disconnect() {}
  }
  vi.stubGlobal("IntersectionObserver", InRangeIntersectionObserver);
  return {
    get observeCount() {
      return observeCount;
    },
    get observedRoot() {
      return observedRoot;
    },
    [Symbol.dispose]: () => vi.unstubAllGlobals(),
  };
}

describe("DiffFileLoadingBoundary", () => {
  it("observes once and loads once while its parent re-renders with a new load", async () => {
    using observer = stubIntersectionObserver();
    const load = vi.fn();
    const view = (count: number) => (
      <div className="diff-render-surface" style={{ height: 80, overflow: "auto" }}>
        <div style={{ height: 200 }} aria-hidden />
        <DiffFileLoadingBoundary load={() => load()} count={count} />
      </div>
    );
    // DiffPanel hands over a new loadNextFiles whenever any file patch changes.
    await using screen = await render(view(8), {
      router: false, // the boundary does not touch routing
    });
    await screen.rerender(view(8));
    await screen.rerender(view(8));
    await screen.rerender(view(8));

    await expect.element(screen.getByRole("status", { name: "Loading diff…" })).toBeInTheDocument();
    expect(observer.observeCount).toBe(1);
    expect(observer.observedRoot).toBe(document.querySelector(".diff-render-surface"));
    expect(load).toHaveBeenCalledTimes(1);

    // A settled batch leaves the boundary in range, so it asks for the next one.
    await screen.rerender(view(4));
    expect(observer.observeCount).toBe(1);
    expect(load).toHaveBeenCalledTimes(2);
  });
});
