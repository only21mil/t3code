import {
  CONFIGURED_LOCAL_SERVER_URLS_MAX_ITEMS,
  PREVIEW_URL_MAX_LENGTH,
} from "@t3tools/contracts/preview";
import { describe, expect, it } from "vite-plus/test";

import { boundConfiguredLocalServerUrls } from "./portDiscoveryState";

describe("boundConfiguredLocalServerUrls", () => {
  it("keeps subscription payloads within the discovery RPC bounds", () => {
    const urls = Array.from(
      { length: CONFIGURED_LOCAL_SERVER_URLS_MAX_ITEMS + 1 },
      (_, index) => `http://localhost:${3_000 + index}`,
    );
    urls.unshift(
      "https://example.com",
      "not a URL",
      `http://localhost/${"a".repeat(PREVIEW_URL_MAX_LENGTH)}`,
    );

    const bounded = boundConfiguredLocalServerUrls(urls);

    expect(bounded).toHaveLength(CONFIGURED_LOCAL_SERVER_URLS_MAX_ITEMS);
    expect(bounded.every((url) => url.startsWith("http://localhost:"))).toBe(true);
  });

  it("retains 127/8, normalized localhost, and IPv6 wildcard preview URLs", () => {
    expect(
      boundConfiguredLocalServerUrls([
        "http://127.0.0.2:3000/app",
        "http://localhost.:5173/",
        "http://LOCALHOST:4000/",
        "http://[::]:8000/",
        "http://127.0.0.2.example.com:3000/",
      ]),
    ).toEqual([
      "http://127.0.0.2:3000/app",
      "http://localhost.:5173/",
      "http://localhost:4000/",
      "http://[::]:8000/",
    ]);
  });
});
