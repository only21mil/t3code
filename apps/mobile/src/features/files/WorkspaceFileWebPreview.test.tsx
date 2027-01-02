import { act, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vite-plus/test";

type ShouldStartLoad = (request: { url: string; isTopFrame?: boolean }) => boolean;

interface WebViewProps {
  readonly source: { readonly uri?: string };
  readonly onShouldStartLoadWithRequest?: ShouldStartLoad;
  readonly onLoadStart?: () => void;
  readonly onLoadProgress?: (event: { nativeEvent: { progress: number; url: string } }) => void;
  readonly onLoadEnd?: () => void;
  readonly onError?: (event: { nativeEvent: { url?: string; description?: string } }) => void;
  readonly onHttpError?: (event: { nativeEvent: { url?: string; statusCode: number } }) => void;
}

const webView = vi.hoisted(() => ({
  shouldStartLoad: null as ShouldStartLoad | null,
  load: null as WebViewProps | null,
  pdf: null as WebViewProps | null,
  pdfMounts: 0,
}));
const platform = vi.hoisted(() => ({ OS: "android" }));
const openURL = vi.hoisted(() => vi.fn(async () => {}));

vi.mock("react-native", () => {
  const Slot = (props: { readonly children?: ReactNode }) => <div>{props.children}</div>;
  return {
    View: Slot,
    Text: Slot,
    Platform: platform,
    Linking: { openURL },
  };
});
vi.mock("expo-file-system", () => ({ File: vi.fn() }));
vi.mock("react-native-webview", () => ({
  WebView: (props: WebViewProps) => {
    const isPdf = props.source.uri?.endsWith(".pdf") ?? false;
    useState(() => {
      if (isPdf) webView.pdfMounts += 1;
    });
    if (isPdf) {
      webView.pdf = props;
      return <div data-pdf-webview={props.source.uri} />;
    }
    webView.shouldStartLoad = props.onShouldStartLoadWithRequest ?? null;
    webView.load = props;
    return null;
  },
}));
vi.mock("react-native-safe-area-context", () => ({
  SafeAreaView: (props: { readonly children?: ReactNode }) => <div>{props.children}</div>,
}));
vi.mock("../../components/ui/AppActivityIndicator", () => ({ AppActivityIndicator: () => null }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: (props: { readonly children?: ReactNode }) => <span>{props.children}</span>,
}));
vi.mock("../../components/ui/LoadingStrip", () => ({ LoadingStrip: () => null }));
vi.mock("../../components/ui/ControlPill", () => ({
  ControlPill: (props: { readonly label?: string; readonly onPress?: () => void }) => (
    <button onClick={props.onPress}>{props.label}</button>
  ),
}));
vi.mock("../../components/ui/useBarInset", () => ({
  useContentTopInset: () => 0,
  useUnadjustedBottomInset: () => 0,
}));
vi.mock("../../lib/backHandler", () => ({ useHardwareBack: () => {} }));
vi.mock("../../lib/attachmentDownload", () => ({ downloadAttachmentForPreview: vi.fn() }));
vi.mock("../../lib/webViewDecelerationRate", () => ({ webViewDecelerationRate: "normal" }));
vi.mock("./FilePreviewFeedback", () => ({
  FilePreviewLoading: () => null,
  FilePreviewNotice: (props: { readonly title?: string; readonly children: string }) => (
    <div>
      {props.title ? <strong>{props.title}</strong> : null}
      <span>{props.children}</span>
    </div>
  ),
}));

import { WorkspaceFileWebPreview } from "./WorkspaceFileWebPreview";

it("hands top-frame links to other sites to the system browser", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.createElement("div"));
  onTestFinished(() => {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  });
  const documentUri = "http://192.168.1.20:3773/api/assets/abc/report.html?token=t";
  act(() => root.render(<WorkspaceFileWebPreview uri={documentUri} />));
  const shouldStartLoad = webView.shouldStartLoad!;

  expect(shouldStartLoad({ url: "https://example.com/", isTopFrame: true })).toBe(false);
  await act(async () => {});
  expect(openURL).toHaveBeenCalledWith("https://example.com/");

  openURL.mockClear();
  const sameServer = "http://192.168.1.20:3773/api/assets/abc/other.html?token=t";
  expect(shouldStartLoad({ url: sameServer, isTopFrame: true })).toBe(true);
  expect(shouldStartLoad({ url: `${documentUri}#bottom`, isTopFrame: true })).toBe(true);
  expect(openURL).not.toHaveBeenCalled();
});

it("reports a page that iOS cut while it loaded, but no page that finished", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  platform.OS = "ios";
  const root = createRoot(document.createElement("div"));
  onTestFinished(() => {
    act(() => root.unmount());
    platform.OS = "android";
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  const url = "http://192.168.1.20:3773/api/assets/abc/report.html?token=t";
  const onLoadError = vi.fn();
  act(() => root.render(<WorkspaceFileWebPreview uri={url} onLoadError={onLoadError} />));
  const progress = (value: number) =>
    webView.load!.onLoadProgress!({ nativeEvent: { progress: value, url } });

  act(() => {
    webView.load!.onLoadStart!();
    progress(0.5);
    progress(1);
    webView.load!.onLoadEnd!();
  });
  // A frame that the finished page adds later.
  act(() => progress(1));
  act(() => vi.advanceTimersByTime(5_000));
  expect(onLoadError).not.toHaveBeenCalled();

  act(() => {
    webView.load!.onLoadStart!();
    // The page changes its own address while it loads.
    webView.load!.onLoadEnd!();
    progress(1);
  });
  act(() => vi.advanceTimersByTime(5_000));
  expect(onLoadError).toHaveBeenCalledTimes(1);
});

it("remounts a linked PDF when retried after an iOS WebView network or HTTP error", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  platform.OS = "ios";
  webView.pdfMounts = 0;
  const container = document.createElement("div");
  const root = createRoot(container);
  onTestFinished(() => {
    act(() => root.unmount());
    platform.OS = "android";
    webView.pdf = null;
    webView.pdfMounts = 0;
    vi.unstubAllGlobals();
  });

  const documentUri = "http://192.168.1.20:3773/api/assets/abc/report.html?token=t";
  const pdfUri = "https://example.com/report.pdf";
  act(() => root.render(<WorkspaceFileWebPreview uri={documentUri} />));

  act(() => {
    expect(webView.shouldStartLoad!({ url: pdfUri, isTopFrame: true })).toBe(false);
  });
  expect(webView.pdfMounts).toBe(1);
  expect(webView.pdf?.source.uri).toBe(pdfUri);
  expect(container.querySelector(`[data-pdf-webview="${pdfUri}"]`)).not.toBeNull();

  act(() =>
    webView.pdf!.onError!({
      nativeEvent: { url: pdfUri, description: "The Internet connection appears to be offline." },
    }),
  );
  expect(container.textContent).toContain("Could not load PDF");
  expect(container.textContent).toContain("The Internet connection appears to be offline.");
  expect(container.querySelector(`[data-pdf-webview="${pdfUri}"]`)).toBeNull();

  const retryButton = () =>
    [...container.querySelectorAll("button")].find((button) => button.textContent === "Try again");
  act(() => retryButton()!.click());
  expect(container.textContent).not.toContain("Could not load PDF");
  expect(webView.pdfMounts).toBe(2);
  expect(webView.pdf?.source.uri).toBe(pdfUri);
  expect(container.querySelector(`[data-pdf-webview="${pdfUri}"]`)).not.toBeNull();

  act(() => webView.pdf!.onHttpError!({ nativeEvent: { url: pdfUri, statusCode: 503 } }));
  expect(container.textContent).toContain("Could not load PDF");
  expect(container.textContent).toContain("The server returned HTTP 503.");
  expect(container.querySelector(`[data-pdf-webview="${pdfUri}"]`)).toBeNull();

  act(() => retryButton()!.click());
  expect(container.textContent).not.toContain("Could not load PDF");
  expect(webView.pdfMounts).toBe(3);
  expect(webView.pdf?.source.uri).toBe(pdfUri);
});
