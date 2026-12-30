import { ScrollArea as ScrollAreaPrimitive } from "@base-ui/react/scroll-area";

import { cn } from "~/lib/utils";

function getVirtualizedScrollFadeClassName({ top, bottom }: { top: boolean; bottom: boolean }) {
  if (!top && !bottom) return undefined;

  return cn(
    "virtualized-scroll-fade [--fade-size:1.5rem]",
    top &&
      bottom &&
      "[--virtualized-scroll-fade-mask:linear-gradient(to_bottom,transparent,black_var(--fade-size),black_calc(100%-var(--fade-size)),transparent)]",
    top &&
      !bottom &&
      "[--virtualized-scroll-fade-mask:linear-gradient(to_bottom,transparent,black_var(--fade-size))]",
    !top &&
      bottom &&
      "[--virtualized-scroll-fade-mask:linear-gradient(to_bottom,black_calc(100%-var(--fade-size)),transparent)]",
  );
}

function ScrollArea({
  className,
  children,
  scrollFade = false,
  scrollFadePadding = true,
  scrollbarGutter = false,
  hideScrollbars = false,
  alwaysShowScrollbars = false,
  chainVerticalScroll = false,
  observeContent = false,
  contentClassName,
  radius = "inherit",
  viewportTabIndex,
  focusRing = true,
  ...props
}: ScrollAreaPrimitive.Root.Props & {
  /**
   * "horizontal" is for content that only overflows sideways and can be very tall: it uses one
   * gradient, because Chromium rasterizes the four-sided mask slowly at some subpixel heights.
   */
  scrollFade?: boolean | "horizontal";
  scrollFadePadding?: boolean;
  scrollbarGutter?: boolean;
  hideScrollbars?: boolean;
  /**
   * Keep the custom scrollbar visible at rest when its axis overflows, rather than waiting for
   * hover or scrolling.
   */
  alwaysShowScrollbars?: boolean | "horizontal";
  chainVerticalScroll?: boolean;
  observeContent?: boolean;
  /**
   * Overrides the default `minWidth: 0` content wrapper sizing when `observeContent` is enabled,
   * for layouts that switch between intrinsic horizontal width and full-width vertical stacking.
   */
  contentClassName?: string;
  radius?: "inherit" | "none";
  viewportTabIndex?: number;
  /**
   * Off for a pane whose own contents take the keys, where a ring would only outline the
   * whole pane, clipped at its edges. Such a pane is then no Tab stop either, so Tab never
   * lands on something it cannot show; a click still focuses it.
   */
  focusRing?: boolean;
}) {
  return (
    <ScrollAreaPrimitive.Root
      className={cn(
        "relative size-full min-h-0 overflow-hidden",
        radius === "none" ? "rounded-none" : "rounded-[inherit]",
        className,
      )}
      {...props}
    >
      <ScrollAreaPrimitive.Viewport
        {...(viewportTabIndex === undefined
          ? focusRing
            ? {}
            : { tabIndex: -1 }
          : { tabIndex: viewportTabIndex })}
        className={cn(
          "h-full max-h-[inherit] overflow-auto overscroll-contain rounded-[inherit] outline-none data-has-overflow-x:overscroll-x-contain",
          focusRing &&
            "transition-shadow focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background",
          chainVerticalScroll && "overscroll-y-auto",
          scrollFade && "focus-visible:mask-none [--fade-size:1.5rem]",
          scrollFade === true &&
            "mask-t-from-[calc(100%-min(var(--fade-size),var(--scroll-area-overflow-y-start)))] mask-b-from-[calc(100%-min(var(--fade-size),var(--scroll-area-overflow-y-end)))] mask-l-from-[calc(100%-min(var(--fade-size),var(--scroll-area-overflow-x-start)))] mask-r-from-[calc(100%-min(var(--fade-size),var(--scroll-area-overflow-x-end)))]",
          scrollFade === "horizontal" &&
            "mask-[linear-gradient(to_right,transparent,black_min(var(--fade-size),var(--scroll-area-overflow-x-start)),black_calc(100%-min(var(--fade-size),var(--scroll-area-overflow-x-end))),transparent)] mask-no-repeat",
          scrollFade && scrollFadePadding && "scroll-p-[var(--fade-size)]",
          scrollFade && !scrollFadePadding && "has-focus-visible:mask-none",
          scrollbarGutter && "scrollbar-gutter-stable",
          hideScrollbars &&
            "[-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
        )}
        data-slot="scroll-area-viewport"
      >
        {observeContent ? (
          // Base UI only observes content resizes through Content; minWidth overrides its fit-content default.
          <ScrollAreaPrimitive.Content
            className={contentClassName}
            style={contentClassName ? { minWidth: "" } : { minWidth: 0 }}
          >
            {children}
          </ScrollAreaPrimitive.Content>
        ) : (
          children
        )}
      </ScrollAreaPrimitive.Viewport>
      {!hideScrollbars && (
        <>
          <ScrollBar orientation="vertical" alwaysVisible={alwaysShowScrollbars === true} />
          <ScrollBar
            orientation="horizontal"
            alwaysVisible={alwaysShowScrollbars === true || alwaysShowScrollbars === "horizontal"}
          />
          <ScrollAreaPrimitive.Corner data-slot="scroll-area-corner" />
        </>
      )}
    </ScrollAreaPrimitive.Root>
  );
}

function ScrollBar({
  className,
  orientation = "vertical",
  alwaysVisible = false,
  ...props
}: ScrollAreaPrimitive.Scrollbar.Props & {
  alwaysVisible?: boolean;
}) {
  return (
    <ScrollAreaPrimitive.Scrollbar
      className={cn(
        "flex transition-opacity delay-300 data-[orientation=horizontal]:mb-px data-[orientation=vertical]:my-1 data-[orientation=vertical]:mr-px data-[orientation=vertical]:w-1.5 data-[orientation=horizontal]:flex-col",
        alwaysVisible
          ? "opacity-100 data-[orientation=horizontal]:mx-1.5 data-[orientation=horizontal]:h-2.5 data-[orientation=horizontal]:py-0.5 [--app-scrollbar-thumb:color-mix(in_srgb,var(--muted-foreground)_45%,transparent)] [--app-scrollbar-thumb-hover:color-mix(in_srgb,var(--muted-foreground)_70%,transparent)]"
          : "opacity-0 data-[orientation=horizontal]:mx-1 data-[orientation=horizontal]:h-1.5 data-hovering:opacity-100 data-scrolling:opacity-100 data-hovering:delay-0 data-scrolling:delay-0 data-hovering:duration-100 data-scrolling:duration-100",
        className,
      )}
      data-slot="scroll-area-scrollbar"
      orientation={orientation}
      {...props}
    >
      <ScrollAreaPrimitive.Thumb
        className="relative flex-1 rounded-full bg-[var(--app-scrollbar-thumb)] transition-colors hover:bg-[var(--app-scrollbar-thumb-hover)]"
        data-slot="scroll-area-thumb"
      />
    </ScrollAreaPrimitive.Scrollbar>
  );
}

export { getVirtualizedScrollFadeClassName, ScrollArea, ScrollBar };
