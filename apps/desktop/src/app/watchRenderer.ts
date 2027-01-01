const ERR_ABORTED = -3;

// Pause new work until the current page survives a cancellation or loses its registration.
export function watchRenderer(
  contents: Electron.WebContents,
  onUnavailable: () => void,
  setNavigating: (navigating: boolean) => void,
) {
  let navigating = false;
  const start = (event: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>) => {
    if (!event.isMainFrame || event.isSameDocument) return;
    navigating = true;
    setNavigating(true);
  };
  const failed = (
    _event: Electron.Event,
    code: number,
    _description: string,
    _url: string,
    isMainFrame: boolean,
  ) => {
    // Electron commits an error page without emitting did-navigate.
    if (navigating && isMainFrame && code !== ERR_ABORTED) onUnavailable();
  };
  const stop = () => {
    if (!navigating) return;
    navigating = false;
    setNavigating(false);
  };
  contents.on("did-start-navigation", start);
  contents.on("did-navigate", onUnavailable);
  contents.on("did-fail-load", failed);
  contents.on("did-stop-loading", stop);
  contents.on("render-process-gone", onUnavailable);
  contents.once("destroyed", onUnavailable);
  return () => {
    contents.off("did-start-navigation", start);
    contents.off("did-navigate", onUnavailable);
    contents.off("did-fail-load", failed);
    contents.off("did-stop-loading", stop);
    contents.off("render-process-gone", onUnavailable);
    contents.off("destroyed", onUnavailable);
  };
}
