/* oxlint-disable react/no-array-index-key -- A page keeps its ordinal throughout incremental layout. */
import { useGT } from "gt-react";
import { useStableCallback } from "~/hooks/useStableCallback";
import { observeResize } from "~/lib/observeResize";
import {
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";

export type PageSize = {
  readonly width: number;
  readonly height: number;
  readonly background?: string | undefined;
};
export type PaintPage = (
  index: number,
  canvas: HTMLCanvasElement,
  scale: number,
  signal: AbortSignal,
) => Promise<void>;

export function OfficePages(props: {
  pages: readonly PageSize[];
  paint: PaintPage;
  kind: "slide" | "page";
  overlay?: (index: number) => ReactNode;
  footer?: (index: number) => ReactNode;
  scrollRef?: RefObject<((index: number, y?: number) => void) | null>;
  onPageChange?: (index: number) => void;
  onError: (error: unknown) => void;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const rows = useRef(new Map<number, HTMLDivElement>());
  const nearListeners = useRef(new Map<Element, (near: boolean) => void>());
  const observerRef = useRef<IntersectionObserver | null>(null);
  const [ratio, setRatio] = useState(1);
  const [width, setWidth] = useState(0);
  const [settledWidth, setSettledWidth] = useState(0);
  const [mounted, setMounted] = useState(6);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Measure the scroll container before paint, share one observer and DPR listener across pages, and release them on unmount.
  useLayoutEffect(() => {
    const root = scroller.current;
    if (!root) return;
    // Pages mount in timer batches that can run before the first resize callback; at width 0 every page has zero height and early page jumps land short.
    setWidth(root.clientWidth);
    let timer: ReturnType<typeof setTimeout>;
    const unobserve = observeResize(root, ([entry]) => {
      if (!entry) return;
      const next = entry.contentRect.width;
      setWidth(next);
      clearTimeout(timer);
      timer = setTimeout(() => setSettledWidth(next), 150);
    });
    const view = root.ownerDocument.defaultView ?? window;
    const observer = new view.IntersectionObserver(
      (entries) => entries.forEach((e) => nearListeners.current.get(e.target)?.(e.isIntersecting)),
      { root, rootMargin: "100% 0px" },
    );
    observerRef.current = observer;
    rows.current.forEach((row) => observer.observe(row));
    let query: MediaQueryList | undefined;
    const sync = () => {
      const next = view.devicePixelRatio || 1;
      setRatio(next);
      query?.removeEventListener("change", sync);
      if (typeof view.matchMedia !== "function") return;
      (query = view.matchMedia(`(resolution: ${next}dppx)`)).addEventListener("change", sync);
    };
    sync();
    return () => {
      clearTimeout(timer);
      unobserve();
      observer.disconnect();
      observerRef.current = null;
      query?.removeEventListener("change", sync);
    };
  }, []);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Yield between page mounting batches with a timer so large documents do not block the browser.
  useEffect(() => {
    if (mounted >= props.pages.length) return;
    const timer = setTimeout(() => setMounted((n) => Math.min(props.pages.length, n + 50)), 0);
    return () => clearTimeout(timer);
  }, [mounted, props.pages.length]);
  // A page laid out or mounted after the request takes the scroll when its row mounts, unless the reader moves first.
  const pendingScroll = useRef<{ index: number; y: number; top: number }>(undefined);
  // The caller already chose the page for a jump; its scroll event must not re-derive one, since a jump clamped at the bottom would read as the last page.
  const programmaticScrollTop = useRef<number>(undefined);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Drop a scroll request for a page the new page list does not have, so a later document never takes it.
  useEffect(() => {
    if ((pendingScroll.current?.index ?? 0) >= props.pages.length)
      pendingScroll.current = undefined;
  }, [props.pages]);
  const cancelPendingScroll = () => {
    pendingScroll.current = undefined;
  };
  const scrollToRow = (row: HTMLDivElement, page: PageSize, y: number) => {
    const root = scroller.current;
    if (!root) return;
    const before = root.scrollTop;
    root.scrollTo({
      top: row.offsetTop + y * Math.min(1, Math.max(0, width - 48) / page.width) - 24,
    });
    if (root.scrollTop !== before) programmaticScrollTop.current = root.scrollTop;
  };
  const register = useStableCallback(
    (index: number, el: HTMLDivElement | null, onNear: (near: boolean) => void) => {
      const prev = rows.current.get(index);
      if (prev === (el ?? undefined)) return;
      if (prev) {
        observerRef.current?.unobserve(prev);
        nearListeners.current.delete(prev);
      }
      if (!el) return void rows.current.delete(index);
      rows.current.set(index, el);
      nearListeners.current.set(el, onNear);
      observerRef.current?.observe(el);
      const pending = pendingScroll.current;
      const page = props.pages[index];
      if (pending?.index !== index || !page) return;
      pendingScroll.current = undefined;
      if (scroller.current?.scrollTop === pending.top) scrollToRow(el, page, pending.y);
    },
  );
  useImperativeHandle(
    props.scrollRef,
    () =>
      (index: number, y = 0) => {
        const row = rows.current.get(index);
        const page = props.pages[index];
        pendingScroll.current =
          row && page ? undefined : { index, y, top: scroller.current?.scrollTop ?? 0 };
        if (row && page) scrollToRow(row, page, y);
      },
    [props.pages, width],
  );
  return (
    <div
      ref={scroller}
      tabIndex={0}
      aria-keyshortcuts="Space Shift+Space"
      className="relative min-h-0 flex-1 overflow-auto bg-muted/60 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      data-office-pages
      onWheel={cancelPendingScroll}
      onPointerDown={cancelPendingScroll}
      onKeyDown={cancelPendingScroll}
      onScroll={() => {
        const root = scroller.current;
        if (!root) return;
        const programmaticTop = programmaticScrollTop.current;
        if (programmaticTop !== undefined) {
          programmaticScrollTop.current = undefined;
          if (Math.abs(root.scrollTop - programmaticTop) <= 1) return;
        }
        if (!props.onPageChange) return;
        if (
          root.scrollHeight > root.clientHeight &&
          root.scrollTop + root.clientHeight >= root.scrollHeight - 1
        ) {
          props.onPageChange(Math.min(mounted, props.pages.length) - 1);
          return;
        }
        for (let index = 0, count = Math.min(mounted, props.pages.length); index < count; index++) {
          const row = rows.current.get(index);
          if (row && row.offsetTop + row.offsetHeight > root.scrollTop + 24) {
            props.onPageChange(index);
            break;
          }
        }
      }}
    >
      <div className="flex flex-col items-center gap-4 py-6">
        {props.pages.slice(0, mounted).map((page, index) => (
          <OfficePage
            key={index}
            page={page}
            index={index}
            register={register}
            ratio={ratio}
            scale={Math.min(1, Math.max(0, width - 48) / page.width)}
            rasterScale={Math.min(1, Math.max(0, (settledWidth || width) - 48) / page.width)}
            {...props}
          />
        ))}
      </div>
    </div>
  );
}

function OfficePage(props: {
  page: PageSize;
  index: number;
  register: (i: number, el: HTMLDivElement | null, onNear: (near: boolean) => void) => void;
  ratio: number;
  scale: number;
  rasterScale: number;
  paint: PaintPage;
  kind: "slide" | "page";
  overlay?: (index: number) => ReactNode;
  footer?: (index: number) => ReactNode;
  onError: (error: unknown) => void;
}) {
  const { rasterScale, index, onError, page, paint, scale, register, kind, overlay, footer } =
    props;
  const { ratio } = props;
  const gt = useGT();
  const canvas = useRef<HTMLCanvasElement>(null);
  const [near, setNear] = useState(false);
  const setRow = useStableCallback((el: HTMLDivElement | null) => register(index, el, setNear));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Paint the visible page canvas at the current raster scale and cancel obsolete paint requests.
  useEffect(() => {
    const target = canvas.current;
    if (!target || !page || !near || ratio <= 0 || rasterScale <= 0) return;
    const controller = new AbortController();
    void paint(index, target, rasterScale, controller.signal).catch((cause: unknown) => {
      if (!controller.signal.aborted) onError(cause);
    });
    return () => controller.abort();
  }, [near, index, page, paint, rasterScale, onError, ratio]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Release the canvas backing store when its page moves away from the viewport.
  useEffect(() => {
    const target = canvas.current;
    if (!near && target) {
      target.width = 0;
      target.height = 0;
    }
  }, [near]);
  return (
    <div className="flex shrink-0 flex-col gap-3" style={{ width: page.width * scale }}>
      <div
        ref={setRow}
        role="group"
        aria-label={
          kind === "slide"
            ? gt`Slide ${{ number: String(index + 1) }}`
            : gt`Page ${{ number: String(index + 1) }}`
        }
        className="relative shrink-0 shadow-md"
        style={{
          width: page.width * scale,
          height: page.height * scale,
          background: page.background ?? "#fff",
        }}
      >
        <canvas ref={canvas} aria-hidden="true" className="absolute inset-0 block size-full" />
        {near ? overlay?.(index) : null}
      </div>
      {footer?.(index)}
    </div>
  );
}
