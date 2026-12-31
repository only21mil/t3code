import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const readPreparedConnection = vi.fn();
const env = vi.hoisted(() => ({ isElectron: false }));

vi.mock("~/state/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/state/session")>()),
  readPreparedConnection,
}));
vi.mock("~/env", () => env);

describe("browser target resolver", () => {
  beforeEach(() => readPreparedConnection.mockReset());

  it("refuses public relay hosts until the authenticated gateway exists", async () => {
    readPreparedConnection.mockReturnValue({ httpBaseUrl: "https://relay.example.com" });
    const { resolveDiscoveredServerUrl } = await import("./browserTargetResolver");
    expect(
      resolveDiscoveredServerUrl(EnvironmentId.make("environment-1"), "http://localhost:5173"),
    ).toBe("http://localhost:5173");
  });

  it("refuses a system-browser localhost URL the client has no route to", async () => {
    const { resolveReachableExternalServerUrl } = await import("./browserTargetResolver");
    const environmentId = EnvironmentId.make("environment-1");
    readPreparedConnection.mockReturnValue({ httpBaseUrl: "https://relay.example.com" });
    expect(() =>
      resolveReachableExternalServerUrl(environmentId, "http://localhost:3000/docs"),
    ).toThrow();
    expect(() =>
      resolveReachableExternalServerUrl(environmentId, "http://app.localhost:5173/assets"),
    ).toThrow();
    expect(() => resolveReachableExternalServerUrl(environmentId, "http://[::]:8000/")).toThrow();
    readPreparedConnection.mockReturnValue(undefined);
    expect(() =>
      resolveReachableExternalServerUrl(environmentId, "http://localhost:3000/docs"),
    ).toThrow();
    readPreparedConnection.mockReturnValue({ httpBaseUrl: "http://192.168.1.25:3773" });
    expect(
      resolveReachableExternalServerUrl(environmentId, "http://localhost:3000/docs?x=1#top"),
    ).toBe("http://192.168.1.25:3000/docs?x=1#top");
    expect(
      resolveReachableExternalServerUrl(environmentId, "http://app.localhost:5173/assets?x=1#top"),
    ).toBe("http://192.168.1.25:5173/assets?x=1#top");
    expect(resolveReachableExternalServerUrl(environmentId, "http://127.0.0.2:8080/health")).toBe(
      "http://192.168.1.25:8080/health",
    );
    expect(resolveReachableExternalServerUrl(environmentId, "http://[::]:8000/")).toBe(
      "http://192.168.1.25:8000/",
    );
  });

  it("maps discovered loopback servers onto a remote environment host", async () => {
    readPreparedConnection.mockReturnValue({ httpBaseUrl: "http://192.168.1.25:3773" });
    const { resolveDiscoveredServerUrl } = await import("./browserTargetResolver");
    expect(
      resolveDiscoveredServerUrl(EnvironmentId.make("environment-1"), "localhost:3000/app"),
    ).toBe("http://192.168.1.25:3000/app");
    expect(
      resolveDiscoveredServerUrl(EnvironmentId.make("environment-1"), "app.localhost:5173/assets"),
    ).toBe("http://192.168.1.25:5173/assets");
  });

  it("keeps an explicit loopback host when the web client reaches the environment on loopback", async () => {
    readPreparedConnection.mockReturnValue({ httpBaseUrl: "http://127.0.0.1:3773" });
    const { resolveReachableExternalServerUrl } = await import("./browserTargetResolver");
    const environmentId = EnvironmentId.make("environment-1");
    expect(
      resolveReachableExternalServerUrl(environmentId, "http://127.0.0.1:8081/config?q=1#top"),
    ).toBe("http://127.0.0.1:8081/config?q=1#top");
    expect(
      resolveReachableExternalServerUrl(environmentId, "http://app.localhost:5173/assets"),
    ).toBe("http://app.localhost:5173/assets");
    expect(resolveReachableExternalServerUrl(environmentId, "http://[::1]:8081/config")).toBe(
      "http://[::1]:8081/config",
    );
    expect(resolveReachableExternalServerUrl(environmentId, "http://0.0.0.0:8081/config")).toBe(
      "http://localhost:8081/config",
    );
    expect(resolveReachableExternalServerUrl(environmentId, "http://[::]:8081/config")).toBe(
      "http://localhost:8081/config",
    );
    readPreparedConnection.mockReturnValue({ httpBaseUrl: "http://t3.localhost:3773" });
    expect(
      resolveReachableExternalServerUrl(environmentId, "http://app.localhost:5173/assets"),
    ).toBe("http://app.localhost:5173/assets");
  });

  it("keeps localhost for servers on the desktop's own WSL or primary backend", async () => {
    // WSL NAT advertises a distro IP, but loopback-bound servers only answer on localhost.
    const { resolveDiscoveredServerUrl, resolveExternalServerUrl } =
      await import("./browserTargetResolver");
    env.isElectron = true;
    try {
      for (const target of [
        { _tag: "BearerConnectionTarget", connectionId: "local:wsl:Ubuntu" },
        { _tag: "PrimaryConnectionTarget" },
      ]) {
        readPreparedConnection.mockReturnValue({ httpBaseUrl: "http://172.24.66.27:3773", target });
        expect(
          resolveDiscoveredServerUrl(EnvironmentId.make("environment-1"), "localhost:3001/"),
        ).toBe("http://localhost:3001/");
      }
      readPreparedConnection.mockReturnValue({
        httpBaseUrl: "http://192.168.1.25:3773",
        target: { _tag: "BearerConnectionTarget", connectionId: "saved:remote" },
      });
      // The webview's partition tunnels to the environment; the system browser has no tunnel.
      expect(
        resolveDiscoveredServerUrl(EnvironmentId.make("environment-1"), "localhost:3001/"),
      ).toBe("http://localhost:3001/");
      expect(
        resolveDiscoveredServerUrl(
          EnvironmentId.make("environment-1"),
          "app.localhost:5173/assets",
        ),
      ).toBe("http://app.localhost:5173/assets");
      expect(resolveExternalServerUrl(EnvironmentId.make("environment-1"), "localhost:3001/")).toBe(
        "http://192.168.1.25:3001/",
      );
      expect(
        resolveExternalServerUrl(EnvironmentId.make("environment-1"), "app.localhost:5173/assets"),
      ).toBe("http://192.168.1.25:5173/assets");
      readPreparedConnection.mockReturnValue({
        httpBaseUrl: "http://127.0.0.1:43123",
        target: { _tag: "SshConnectionTarget" },
      });
      expect(
        resolveExternalServerUrl(EnvironmentId.make("environment-1"), "http://[::1]:8081/config"),
      ).toBe("http://localhost:8081/config");
      expect(
        resolveExternalServerUrl(
          EnvironmentId.make("environment-1"),
          "http://app.localhost:5173/assets?x=1#top",
        ),
      ).toBe("http://app.localhost:5173/assets?x=1#top");
      expect(
        resolveExternalServerUrl(EnvironmentId.make("environment-1"), "http://0.0.0.0:8081/config"),
      ).toBe("http://localhost:8081/config");
    } finally {
      env.isElectron = false;
    }
  });

  it("preserves *.localhost subdomains in forwardedUrl while normalizing other loopback hosts", async () => {
    const { forwardedUrl } = await import("~/state/portForwards");
    const samePort = {
      environmentId: EnvironmentId.make("environment-1"),
      remotePort: 5173,
      localPort: 5173,
    };
    const remappedPort = {
      environmentId: EnvironmentId.make("environment-1"),
      remotePort: 5173,
      localPort: 54321,
    };
    expect(forwardedUrl(samePort, "http://app.localhost:5173/assets?x=1#top")).toBe(
      "http://app.localhost:5173/assets?x=1#top",
    );
    expect(forwardedUrl(remappedPort, "http://api.dev.localhost:5173/assets")).toBe(
      "http://api.dev.localhost:54321/assets",
    );
    expect(forwardedUrl(remappedPort, "http://127.0.0.1:5173/assets")).toBe(
      "http://localhost:54321/assets",
    );
    expect(forwardedUrl(remappedPort, "http://127.0.0.2:5173/assets")).toBe(
      "http://localhost:54321/assets",
    );
    expect(forwardedUrl(remappedPort, "http://[::1]:5173/assets")).toBe(
      "http://localhost:54321/assets",
    );
    expect(forwardedUrl(remappedPort, "http://0.0.0.0:5173/assets")).toBe(
      "http://localhost:54321/assets",
    );
    expect(forwardedUrl(remappedPort, "http://[::]:5173/assets")).toBe(
      "http://localhost:54321/assets",
    );
    expect(forwardedUrl(remappedPort)).toBe("http://localhost:54321/");
  });

  it("extracts loopback web ports for .localhost subdomains and rejects non-loopback hosts", async () => {
    const { loopbackWebPort } = await import("./useOpenInSystemBrowser");
    expect(loopbackWebPort("http://app.localhost:5173/assets")).toBe(5173);
    expect(loopbackWebPort("http://api.dev.localhost/assets")).toBe(80);
    expect(loopbackWebPort("https://app.localhost/assets")).toBe(443);
    expect(loopbackWebPort("http://127.0.0.2:3000/")).toBe(3000);
    expect(loopbackWebPort("http://[::]:8000/")).toBe(8000);
    expect(loopbackWebPort("http://.localhost:5173/")).toBeNull();
    expect(loopbackWebPort("https://example.com:5173/")).toBeNull();
  });
});
