import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const { Children, loaded, state } = vi.hoisted(() => ({
  Children: ({ children }: { children?: ReactNode }) => <>{children}</>,
  loaded: [] as string[],
  state: {
    emptyState: null as { title: string; detail: string; onAction?: () => void } | null,
    webViewProps: null as {
      onAccess?: (available: boolean) => void;
      onNavigationChange?: (navigation: {
        url: string;
        title: string;
        loading: boolean;
        canGoBack: boolean;
        canGoForward: boolean;
      }) => void;
      onLoadError?: (failure: {
        url: string;
        unsupported: boolean;
        description: string;
        cause?: "environment" | "port" | "outdated";
      }) => void;
    } | null,
  },
}));

vi.mock("react-native", () => ({ View: Children }));
vi.mock("react-native-safe-area-context", () => ({ SafeAreaView: Children }));
vi.mock("@react-navigation/native", () => ({ useNavigation: () => ({ goBack: vi.fn() }) }));
vi.mock("../../components/ui/AppText", () => ({ AppText: Children }));
vi.mock("../../components/ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("../../components/ui/EmptyState", () => ({
  EmptyState: (props: { title: string; detail: string; onAction?: () => void }) => {
    state.emptyState = props;
    return null;
  },
}));
vi.mock("../../state/entities", () => ({ useEnvironmentPreviewTunnelOff: () => false }));
vi.mock("../../state/environments", () => ({
  useEnvironments: () => ({ presentationById: new Map() }),
}));
vi.mock("../settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({ themeVariables: {} }),
}));
vi.mock("./BrowserBar", () => ({
  BrowserChrome: (props: {
    children: (page: { topInset: number; onScrollDirection: () => void }) => ReactNode;
  }) => <>{props.children({ topInset: 0, onScrollDirection: () => {} })}</>,
}));
vi.mock("./TunnelWebView", () => ({
  TunnelWebView: (props: {
    url: string;
    onAccess?: (available: boolean) => void;
    onNavigationChange?: (navigation: {
      url: string;
      title: string;
      loading: boolean;
      canGoBack: boolean;
      canGoForward: boolean;
    }) => void;
    onLoadError?: (failure: {
      url: string;
      unsupported: boolean;
      description: string;
      cause?: "environment" | "port" | "outdated";
    }) => void;
  }) => {
    loaded.push(props.url);
    state.webViewProps = props;
    return null;
  },
}));

import { LocalPreviewRouteScreen } from "./LocalPreviewRouteScreen";

it("gives the webview only web addresses from the route, on open and on a later link", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(document.createElement("div"));
  const show = (url: string) => {
    loaded.length = 0;
    act(() =>
      root.render(<LocalPreviewRouteScreen route={{ params: { environmentId: "env-1", url } }} />),
    );
    return loaded.at(-1);
  };

  try {
    expect(show("http://0.0.0.0:5173/app")).toBe("http://localhost:5173/app");
    expect(show("javascript:document.title='x'")).toBe("");
    expect(show("https://example.com/docs")).toBe("https://example.com/docs");
    expect(show("file:///data/local/tmp/a.html")).toBe("");
    expect(show("intent://example.com#Intent;scheme=http;end")).toBe("");
  } finally {
    act(() => root.unmount());
  }
});

it("keeps an explicit load error cause until a new navigation or retry", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  state.emptyState = null;
  state.webViewProps = null;
  const emptyState = () => state.emptyState;
  const webView = () => state.webViewProps;
  const root = createRoot(document.createElement("div"));

  try {
    act(() =>
      root.render(
        <LocalPreviewRouteScreen
          route={{ params: { environmentId: "env-1", url: "http://localhost:3000/" } }}
        />,
      ),
    );

    act(() => {
      webView()?.onLoadError?.({
        url: "http://localhost:3000/",
        unsupported: false,
        description: "error",
        cause: "environment",
      });
    });
    expect(emptyState()?.title).toContain("Not connected");

    // A background socket on another port succeeding must not turn the explicit error into a dead port.
    act(() => {
      webView()?.onAccess?.(true);
    });
    expect(emptyState()?.title).toContain("Not connected");

    // An explicit port error must not be overwritten by a background access denial either.
    act(() => {
      webView()?.onLoadError?.({
        url: "http://localhost:3000/",
        unsupported: false,
        description: "error",
        cause: "port",
      });
    });
    act(() => {
      webView()?.onAccess?.(false);
    });
    expect(emptyState()?.title).toContain("Can't reach");
    expect(emptyState()?.detail).toContain("Nothing is listening on port 3000");

    // An explicit outdated error also stays put across access updates.
    act(() => {
      webView()?.onLoadError?.({
        url: "http://localhost:3000/",
        unsupported: false,
        description: "error",
        cause: "outdated",
      });
    });
    act(() => {
      webView()?.onAccess?.(true);
    });
    expect(emptyState()?.title).toContain("Update T3 Code");

    // A new navigation clears the explicit cause so a causeless error falls back to onAccess.
    act(() => {
      webView()?.onAccess?.(false);
      webView()?.onNavigationChange?.({
        url: "http://localhost:3000/",
        title: "",
        loading: true,
        canGoBack: false,
        canGoForward: false,
      });
      webView()?.onLoadError?.({
        url: "http://localhost:3000/",
        unsupported: false,
        description: "error",
      });
    });
    expect(emptyState()?.title).toContain("Not connected");

    // Retrying also clears the explicit cause before the next failure.
    act(() => {
      webView()?.onLoadError?.({
        url: "http://localhost:3000/",
        unsupported: false,
        description: "error",
        cause: "outdated",
      });
    });
    act(() => {
      emptyState()?.onAction?.();
      webView()?.onAccess?.(true);
      webView()?.onLoadError?.({
        url: "http://localhost:3000/",
        unsupported: false,
        description: "error",
      });
    });
    expect(emptyState()?.title).toContain("Can't reach");
  } finally {
    act(() => root.unmount());
  }
});
