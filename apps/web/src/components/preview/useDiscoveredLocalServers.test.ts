import type { DiscoveredLocalServer } from "@t3tools/contracts/preview";
import { describe, expect, it } from "vite-plus/test";

import { mergeServers } from "./useDiscoveredLocalServers";

const scannerServer = (
  overrides: Partial<DiscoveredLocalServer & { requestedUrl: string }>,
): DiscoveredLocalServer & { requestedUrl: string } => ({
  host: "localhost",
  port: 5173,
  url: "http://localhost:5173",
  requestedUrl: overrides.url ?? "http://localhost:5173",
  processName: "vite",
  pid: 1234,
  terminal: null,
  ...overrides,
});

describe("mergeServers", () => {
  it("enriches a configured entry with live process metadata when scanner sees it", () => {
    const result = mergeServers({
      scanner: [scannerServer({ port: 5173, processName: "node", pid: 9999 })],
      configuredUrls: ["http://localhost:5173"],
    });
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      port: 5173,
      source: "configured",
      processName: "node",
      pid: 9999,
    });
  });

  it.each(["127.0.0.1", "localhost.", "LOCALHOST", "[::]", "[::1]", "0.0.0.0"])(
    "matches configured loopback alias %s to a live localhost server",
    (host) => {
      const result = mergeServers({
        scanner: [
          scannerServer({ requestedUrl: `http://localhost:5173/dashboard?mode=test#results` }),
        ],
        configuredUrls: [`http://${host}:5173/dashboard?mode=test#results`],
      });
      expect(result).toHaveLength(1);
      expect(result[0]?.source).toBe("configured");
      expect(result[0]?.requestedUrl).toBe("http://localhost:5173/dashboard?mode=test#results");
    },
  );

  it("keeps non-127.0.0.1 127/8 bind addresses distinct from localhost on the same port", () => {
    const mismatched = mergeServers({
      scanner: [scannerServer({ host: "localhost", port: 5173, pid: 1001 })],
      configuredUrls: ["http://127.0.0.2:5173/app"],
      configuredUrlProbing: false,
    });
    expect(mismatched).toMatchObject([
      {
        host: "localhost",
        port: 5173,
        pid: 1001,
        source: "scanner",
        requestedUrl: "http://localhost:5173",
      },
    ]);

    const both = mergeServers({
      scanner: [
        scannerServer({ host: "localhost", port: 5173, pid: 1001, url: "http://localhost:5173" }),
        scannerServer({ host: "127.0.0.2", port: 5173, pid: 1002, url: "http://127.0.0.2:5173" }),
      ],
      configuredUrls: ["http://127.0.0.2:5173/app"],
      configuredUrlProbing: false,
    });
    expect(both).toMatchObject([
      {
        host: "127.0.0.2",
        port: 5173,
        pid: 1002,
        source: "configured",
        requestedUrl: "http://127.0.0.2:5173/app",
      },
      {
        host: "localhost",
        port: 5173,
        pid: 1001,
        source: "scanner",
        requestedUrl: "http://localhost:5173",
      },
    ]);
  });
});
