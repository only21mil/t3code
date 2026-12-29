import { createPortal } from "react-dom";
import { describe, expect, it, vi } from "vite-plus/test";

import { RenderedMarkdownFind } from "~/components/files/RenderedMarkdownFind";
import { OwnerWindowContext } from "~/lib/ownerWindow";
import { render } from "../../../test/render";

import {
  collectFindRuns,
  collectThreadFindRanges,
  findRunRange,
  revealFolded,
  useThreadFindHighlights,
} from "./threadFindHighlights";
import { readThreadFindPosition } from "./threadFindPosition";

function row(html: string) {
  const container = document.createElement("div");
  container.innerHTML = `<div data-timeline-row-id="row"><div data-thread-find-text>${html}</div></div>`;
  return container;
}

describe("collectThreadFindRanges", () => {
  it("finds matches split across inline token spans, in order", () => {
    const container = row(
      "<pre><code><span>con</span><span>st</span> a = <span>c</span>onst; const</code></pre>",
    );
    const ranges = collectThreadFindRanges(container, "const");
    expect(ranges.map((match) => [match.occurrence, match.range.toString()])).toEqual([
      [0, "const"],
      [1, "const"],
      [2, "const"],
    ]);
  });

  it("walks nested token siblings across comments but stops at ignored content", () => {
    const container = row(
      "<pre><code><span>con<!--gap--><i>st</i></span> <span>n</span> = 1; " +
        "<span>con</span><span data-thread-find-ignore>skip</span>st n</code></pre>",
    );
    const matches = collectThreadFindRanges(container, "const n");
    expect(matches.map((match) => match.range.toString())).toEqual(["const n"]);
  });

  it("highlights the matched text after a CRLF line break in a text node", () => {
    const container = row('<span class="whitespace-pre-wrap"></span>');
    // React sets text directly, so the CRLF reaches the DOM as two code units.
    container.querySelector("span")!.textContent = "first\r\nneedle";
    expect(
      collectThreadFindRanges(container, "needle").map((match) => match.range.toString()),
    ).toEqual(["needle"]);
    expect(
      collectThreadFindRanges(container, "first needle").map((match) => match.range.toString()),
    ).toEqual(["first\r\nneedle"]);
  });

  it("skips text only screen readers get, such as the footnotes label", () => {
    const container = row(
      '<p>Release notes</p><section class="footnotes"><h2 class="sr-only">Footnotes</h2><ol><li><p>More notes</p></li></ol></section>',
    );
    expect(
      collectThreadFindRanges(container, "notes").map((match) => [
        match.occurrence,
        match.range.toString(),
        match.range.startContainer.parentElement?.tagName,
      ]),
    ).toEqual([
      [0, "notes", "P"],
      [1, "notes", "P"],
    ]);
  });

  it("finds a search snippet's phrase across the message's repeated spaces", () => {
    const container = row('<span class="whitespace-pre-wrap">Please deploy  Café today</span>');
    expect(
      collectThreadFindRanges(container, "deploy Café").map((match) => match.range.toString()),
    ).toEqual(["deploy  Café"]);
  });
});

it("reads collapsed spaces as shown for file find and highlights the original text", () => {
  using page = mountTimeline(
    '<p>The release  checklist <b> is</b>\n  ready.</p><p style="white-space: pre-wrap">a  b</p>',
  );
  const runs = collectFindRuns(page.container, true);
  expect(runs.map((run) => run.text)).toEqual(["The release checklist is ready.", "a  b"]);
  expect(findRunRange(runs[0]!, 4, 26)?.toString()).toBe("release  checklist  is\n  ready");
});

function Highlights(props: Parameters<typeof useThreadFindHighlights>[0]) {
  useThreadFindHighlights(props);
  return null;
}

function mountTimeline(html: string) {
  const container = document.createElement("div");
  container.style.cssText = "height: 200px; width: 300px; overflow: auto";
  container.innerHTML = html;
  document.body.append(container);
  return { container, [Symbol.dispose]: () => container.remove() };
}

const painted = () => [...(CSS.highlights.get("t3-thread-find") ?? [])] as Range[];
const paintedIn = (element: Element) =>
  painted().filter((range) => element.contains(range.startContainer)).length;

it("registers a row's matches only while it is near the viewport, and again after its text changes", async () => {
  using timeline = mountTimeline(
    `<div data-list style="height: 100%; overflow: auto">
       <div data-timeline-row-id="near"><div data-thread-find-text>e e e</div></div>
       <div style="height: 5000px"></div>
       <div data-timeline-row-id="far"><div data-thread-find-text>e e</div></div>
     </div>`,
  );
  const list = timeline.container.querySelector("[data-list]")!;
  const [near, far] = [...timeline.container.querySelectorAll("[data-thread-find-text]")];
  const onActiveRange = vi.fn<(range: Range | null) => void>();
  await using _screen = await render(
    <Highlights
      container={timeline.container}
      query="e"
      activeRowId="far"
      activeOccurrence={1}
      navigationId={0}
      onActiveRange={onActiveRange}
    />,
  );
  expect([paintedIn(near!), paintedIn(far!)]).toEqual([3, 0]);
  expect(CSS.highlights.get("t3-thread-find-active")?.size).toBe(1);
  expect(far!.contains(onActiveRange.mock.lastCall?.[0]?.startContainer ?? null)).toBe(true);

  near!.append(" e");
  await vi.waitFor(() => expect(paintedIn(near!)).toBe(4));

  list.scrollTop = list.scrollHeight;
  await vi.waitFor(() => expect([paintedIn(near!), paintedIn(far!)]).toEqual([0, 1]));
});

it("opens a folded match when find navigates to it, and leaves a fold the user closes closed", async () => {
  using timeline = mountTimeline(
    `<div data-timeline-row-id="row"><div hidden="until-found"><div data-thread-find-text>needle needle</div></div></div>`,
  );
  const fold = timeline.container.querySelector("[hidden]")!;
  let reveals = 0;
  fold.addEventListener("beforematch", () => {
    reveals++;
    fold.removeAttribute("hidden");
  });
  const onActiveRange = vi.fn<(range: Range | null) => void>();
  const highlights = (navigationId: number, activeOccurrence: number) => (
    <Highlights
      container={timeline.container}
      query="needle"
      activeRowId="row"
      activeOccurrence={activeOccurrence}
      navigationId={navigationId}
      onActiveRange={onActiveRange}
    />
  );
  const shown = () => vi.waitFor(() => expect(onActiveRange.mock.lastCall?.[0]).toBeTruthy());
  const collapseStays = async () => {
    const calls = onActiveRange.mock.calls.length;
    fold.setAttribute("hidden", "until-found");
    await vi.waitFor(() => expect(onActiveRange.mock.calls.length).toBeGreaterThan(calls));
    expect(fold.hasAttribute("hidden")).toBe(true);
  };
  await using screen = await render(highlights(0, 0));
  await shown();
  await collapseStays();

  await screen.rerender(highlights(1, 1));
  await shown();
  // Stepping to another match inside the open fold does not let it reopen after a collapse.
  await screen.rerender(highlights(2, 0));
  await shown();
  await collapseStays();

  await screen.rerender(highlights(3, 0));
  await shown();
  expect(reveals).toBe(3);
});

it("starts at occurrence 0 when the top visible row forwards to another entry", () => {
  using timeline = mountTimeline(
    `<div data-timeline-row-id="work-1" style="height: 120px">
       <div data-thread-find-text style="height: 30px">needle needle</div>
     </div>
     <div data-timeline-row-id="msg-2" style="height: 120px">
       <div data-thread-find-text>needle</div>
     </div>`,
  );
  timeline.container.scrollTop = 50;
  expect(
    readThreadFindPosition(
      timeline.container,
      "needle",
      (rowId) => (rowId === "work-1" ? "msg-2" : rowId),
      0,
    ),
  ).toEqual({ entryId: "msg-2", occurrence: 0 });
});

it("anchors hidden matches to their enclosing rendered box in readThreadFindPosition", () => {
  const wrapper = document.createElement("div");
  wrapper.innerHTML = `<div style="height: 60px"></div>`;
  document.body.append(wrapper);
  try {
    const timeline = document.createElement("div");
    timeline.style.cssText = "height: 200px; width: 300px; overflow: auto";
    wrapper.append(timeline);

    timeline.innerHTML = `<div data-timeline-row-id="folded">
      <div style="height: 40px">Automation header</div>
      <div class="overflow-hidden"><div hidden data-thread-find-text>needle needle</div></div>
    </div>`;
    expect(readThreadFindPosition(timeline, "needle", (id) => id, 0)).toEqual({
      entryId: "folded",
      occurrence: 0,
    });

    timeline.innerHTML = `<div data-timeline-row-id="mermaid">
      <div data-thread-find-text>
        <p style="margin: 0; height: 40px">needle</p>
        <div>
          <div data-markdown-mermaid style="height: 120px">diagram</div>
          <pre hidden aria-hidden>needle</pre>
        </div>
        <p style="margin: 0; height: 400px">needle</p>
      </div>
    </div>`;
    expect(readThreadFindPosition(timeline, "needle", (id) => id, 0)).toEqual({
      entryId: "mermaid",
      occurrence: 0,
    });
    timeline.scrollTop = 60;
    expect(readThreadFindPosition(timeline, "needle", (id) => id, 0)).toEqual({
      entryId: "mermaid",
      occurrence: 1,
    });
    timeline.scrollTop = 170;
    expect(readThreadFindPosition(timeline, "needle", (id) => id, 0)).toEqual({
      entryId: "mermaid",
      occurrence: 2,
    });
  } finally {
    wrapper.remove();
  }
});

it("uses the owning pop-out window for ranges, computed styles, beforematch events, and animation frames", async () => {
  const popout = window.open("about:blank", "", "popup,width=640,height=480");
  if (!popout) throw new Error("could not open test pop-out");
  using _popout = { [Symbol.dispose]: () => popout.close() };
  const view = popout as typeof window;

  const container = view.document.createElement("div");
  container.style.cssText = "height: 200px; width: 300px; overflow: auto";
  container.innerHTML =
    `<div data-timeline-row-id="row-1">` +
    `<div data-thread-find-text>` +
    `<p style="white-space: pre-wrap">a  b</p>` +
    `<p>needle</p>` +
    `</div>` +
    `<div hidden="until-found"><div data-thread-find-text>hidden-needle</div></div>` +
    `</div>`;
  view.document.body.append(container);

  using mainGetComputedStyle = vi.spyOn(window, "getComputedStyle");
  using popoutGetComputedStyle = vi.spyOn(view, "getComputedStyle");
  const runs = collectFindRuns(container, true);
  expect(runs.map((run) => run.text)).toEqual(["a  b", "needle", "hidden-needle"]);
  const range = findRunRange(runs[1]!, 0, 6);
  expect(range instanceof view.Range).toBe(true);
  expect(range?.toString()).toBe("needle");
  expect(popoutGetComputedStyle).toHaveBeenCalled();
  expect(mainGetComputedStyle).not.toHaveBeenCalled();

  const fold = container.querySelector("[hidden]")!;
  const beforeMatchEvents: Event[] = [];
  fold.addEventListener("beforematch", (event) => {
    beforeMatchEvents.push(event);
  });
  const hiddenRange = findRunRange(runs[2]!, 0, 13)!;
  expect(revealFolded(hiddenRange, container)).toBe(true);
  expect(beforeMatchEvents).toHaveLength(1);
  expect(beforeMatchEvents[0] instanceof view.Event).toBe(true);

  // Freeze main-window rAF to simulate an occluded main window while the pop-out animates.
  using _mainRaf = vi.spyOn(window, "requestAnimationFrame").mockImplementation(() => 1);
  using popoutRaf = vi.spyOn(view, "requestAnimationFrame");
  using popoutCancelRaf = vi.spyOn(view, "cancelAnimationFrame");
  const onActiveRange = vi.fn<(range: Range | null) => void>();
  {
    await using screen = await render(
      <Highlights
        container={container}
        query="needle"
        activeRowId="row-1"
        activeOccurrence={0}
        navigationId={0}
        onActiveRange={onActiveRange}
      />,
    );
    const textHost = container.querySelector<HTMLElement>("[data-thread-find-text]")!;
    expect(view.CSS.highlights.get("t3-thread-find-active")?.size).toBe(1);
    expect(view.CSS.highlights.get("t3-thread-find")?.size).toBe(0);

    textHost.append(" needle");
    await vi.waitFor(() => expect(view.CSS.highlights.get("t3-thread-find")?.size).toBe(1));
    expect(popoutRaf).toHaveBeenCalled();
    expect(mainGetComputedStyle).not.toHaveBeenCalled();

    // Navigating to the folded match dispatches beforematch from the owning pop-out window.
    await screen.rerender(
      <Highlights
        container={container}
        query="needle"
        activeRowId="row-1"
        activeOccurrence={2}
        navigationId={1}
        onActiveRange={onActiveRange}
      />,
    );
    expect(beforeMatchEvents).toHaveLength(2);
    expect(beforeMatchEvents[1] instanceof view.Event).toBe(true);

    // Queue a pending pop-out frame and ensure unmount cancels it on the pop-out window.
    const callsBeforePending = popoutRaf.mock.calls.length;
    popoutRaf.mockImplementationOnce(() => 4242);
    textHost.append(" needle");
    await vi.waitFor(() => expect(popoutRaf).toHaveBeenCalledTimes(callsBeforePending + 1));
  }
  expect(popoutCancelRaf).toHaveBeenCalledWith(4242);
});

it("handles pop-out DOM mutations, scrolling, Escape close, and focus restore in RenderedMarkdownFind", async () => {
  const popout = window.open("about:blank", "", "popup,width=640,height=480");
  if (!popout) throw new Error("could not open test pop-out");
  using _popout = { [Symbol.dispose]: () => popout.close() };
  const view = popout as typeof window;

  const host = view.document.createElement("div");
  host.style.cssText = "height: 300px; width: 400px; display: flex; flex-direction: column";
  view.document.body.append(host);

  using mainGetComputedStyle = vi.spyOn(window, "getComputedStyle");
  using popoutGetComputedStyle = vi.spyOn(view, "getComputedStyle");
  using _mainRaf = vi.spyOn(window, "requestAnimationFrame").mockImplementation(() => 1);
  using popoutRaf = vi.spyOn(view, "requestAnimationFrame");
  using popoutCancelRaf = vi.spyOn(view, "cancelAnimationFrame");

  await using _screen = await render(
    createPortal(
      <OwnerWindowContext value={view}>
        <div
          data-preview-panel-mode="inline"
          style={{ display: "flex", flexDirection: "column", height: "300px" }}
        >
          <RenderedMarkdownFind fileKey="popout.md" content="v1" rowCount={1}>
            <div data-scroller style={{ overflow: "auto", height: "120px" }}>
              <button type="button" data-opener>
                Opener
              </button>
              <div style={{ height: "400px" }} />
              <div data-markdown-find-row={0} style={{ overflow: "auto", height: "80px" }}>
                <div style={{ height: "240px" }} />
                <span data-markdown-math="inline" data-thread-find-math="needle">
                  needle
                </span>
              </div>
            </div>
          </RenderedMarkdownFind>
        </div>
      </OwnerWindowContext>,
      host,
    ),
  );

  const opener = view.document.querySelector<HTMLButtonElement>("[data-opener]")!;
  expect(opener instanceof HTMLElement).toBe(false);
  opener.focus();
  expect(view.document.activeElement).toBe(opener);

  const mod = navigator.platform.toLowerCase().includes("mac") ? "metaKey" : "ctrlKey";
  opener.dispatchEvent(
    new view.KeyboardEvent("keydown", {
      key: "f",
      code: "KeyF",
      [mod]: true,
      bubbles: true,
      cancelable: true,
    }),
  );

  const searchInput = await vi.waitFor(() => {
    const input = view.document.querySelector<HTMLInputElement>('input[role="searchbox"]');
    expect(input).not.toBeNull();
    return input!;
  });
  expect(searchInput instanceof Node).toBe(false);

  const valueSetter = Object.getOwnPropertyDescriptor(
    view.HTMLInputElement.prototype,
    "value",
  )!.set!;
  valueSetter.call(searchInput, "needle");
  searchInput.dispatchEvent(new view.Event("input", { bubbles: true }));

  const scroller = view.document.querySelector<HTMLElement>("[data-scroller]")!;
  const rowEl = view.document.querySelector<HTMLElement>("[data-markdown-find-row]")!;
  expect(rowEl instanceof Element).toBe(false);
  await vi.waitFor(() => {
    expect(view.document.querySelector('[role="status"]')?.textContent).toBe("1/1");
    expect(scroller.scrollTop).toBeGreaterThan(0);
    // The match is an element range whose startContainer is rowEl itself; scrollRangeIntoView must scroll it.
    expect(rowEl.scrollTop).toBeGreaterThan(0);
  });
  expect(popoutGetComputedStyle).toHaveBeenCalled();
  expect(mainGetComputedStyle).not.toHaveBeenCalled();

  // Mutate the pop-out row element directly (not a child text node) to verify Element check + pop-out rAF.
  rowEl.innerHTML = "<p>needle</p><p>needle</p>";
  await vi.waitFor(() => {
    expect(view.document.querySelector('[role="status"]')?.textContent).toBe("1/2");
  });
  expect(popoutRaf).toHaveBeenCalled();

  // Queue a pending pop-out frame before closing to verify cleanup cancels on the pop-out window.
  const callsBeforePending = popoutRaf.mock.calls.length;
  popoutRaf.mockImplementationOnce(() => 7373);
  rowEl.innerHTML = "<p>needle</p><p>needle</p><p>needle</p>";
  await vi.waitFor(() => expect(popoutRaf).toHaveBeenCalledTimes(callsBeforePending + 1));

  searchInput.dispatchEvent(
    new view.KeyboardEvent("keydown", {
      key: "Escape",
      code: "Escape",
      bubbles: true,
      cancelable: true,
    }),
  );
  await vi.waitFor(() => {
    expect(view.document.querySelector('input[role="searchbox"]')).toBeNull();
  });
  expect(popoutCancelRaf).toHaveBeenCalledWith(7373);
  expect(view.document.activeElement).toBe(opener);
});
