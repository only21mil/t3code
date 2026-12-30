/// <reference lib="dom" />
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { expect } from "e2e";
import * as Effect from "effect/Effect";

import { T3_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./t3.ts";

const EXTRA_PROVIDERS = [
  { id: "codex-work", name: "Codex Work", driver: "codex" },
  { id: "claude-team", name: "Claude Team", driver: "claudeAgent" },
  { id: "cursor-dev", name: "Cursor Dev", driver: "cursor" },
  { id: "opencode-lab", name: "OpenCode Lab", driver: "opencode" },
  { id: "copilot-org", name: "Copilot Org", driver: "copilot" },
  { id: "pi-sandbox", name: "Pi Sandbox", driver: "pi" },
] as const;

test(
  "Settings -> Providers keeps a visible horizontal scrollbar in narrow windows",
  WEB,
  async ({ t3, app, browser, screen }) => {
    await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(T3_HOME, app.baseUrl ?? "");
        for (const provider of EXTRA_PROVIDERS) {
          yield* client["server.updateSettings"]({
            patch: {},
            providerInstanceMutation: {
              operation: "upsert",
              instanceId: ProviderInstanceId.make(provider.id),
              instance: {
                driver: ProviderDriverKind.make(provider.driver),
                displayName: provider.name,
                enabled: true,
              },
            },
          });
        }
      }).pipe(Effect.scoped),
    );

    try {
      await browser.setViewport({ width: 720, height: 850 });
      await t3.open("/settings/providers");
      await screen.getByRole("navigation", "Providers", { exact: true }).waitFor();
      await screen.getByRole("button", /Codex Work/).waitFor({ state: "attached" });

      // Move pointer away from the provider strip to verify rest-state discoverability.
      await browser.mouse.move(10, 10);

      const state = await browser.evaluate(() => {
        const nav = document.querySelector<HTMLElement>('nav[aria-label="Providers"]');
        const viewport = nav?.closest<HTMLElement>('[data-slot="scroll-area-viewport"]');
        const root = viewport?.parentElement;
        const scrollbar = root?.querySelector<HTMLElement>(
          '[data-slot="scroll-area-scrollbar"][data-orientation="horizontal"]',
        );
        const scrollbarRect = scrollbar?.getBoundingClientRect();
        const scrollbarStyle = scrollbar ? getComputedStyle(scrollbar) : null;
        return {
          flexDirection: nav ? getComputedStyle(nav).flexDirection : null,
          overflowX: viewport ? viewport.scrollWidth > viewport.clientWidth + 1 : false,
          scrollWidth: viewport?.scrollWidth ?? 0,
          clientWidth: viewport?.clientWidth ?? 0,
          hasScrollbar: scrollbar !== null && scrollbar !== undefined,
          scrollbarOpacity: scrollbarStyle?.opacity ?? null,
          scrollbarWidth: scrollbarRect?.width ?? 0,
          scrollbarHeight: scrollbarRect?.height ?? 0,
          scrollbarRightX: scrollbarRect ? scrollbarRect.right - 8 : 0,
          scrollbarCenterY: scrollbarRect ? scrollbarRect.top + scrollbarRect.height / 2 : 0,
        };
      });

      await app.screenshot("narrow-providers-at-rest");

      expect(state.flexDirection).toBe("row");
      expect(state.overflowX).toBe(true);
      expect(state.hasScrollbar).toBe(true);
      expect(Number(state.scrollbarOpacity)).toBeGreaterThanOrEqual(0.9);
      expect(state.scrollbarWidth).toBeGreaterThan(0);
      expect(state.scrollbarHeight).toBeGreaterThan(0);

      // Click near the right end of the horizontal scrollbar track to reveal off-screen providers.
      await browser.mouse.move(state.scrollbarRightX, state.scrollbarCenterY);
      await browser.mouse.down();
      await browser.mouse.up();
      const afterScroll = await browser.evaluate(() => {
        const nav = document.querySelector<HTMLElement>('nav[aria-label="Providers"]');
        const viewport = nav?.closest<HTMLElement>('[data-slot="scroll-area-viewport"]');
        const lastButton = Array.from(nav?.querySelectorAll("button") ?? []).at(-1);
        const viewportRect = viewport?.getBoundingClientRect();
        const lastRect = lastButton?.getBoundingClientRect();
        return {
          scrollLeft: viewport?.scrollLeft ?? 0,
          lastProviderVisible:
            viewportRect !== undefined &&
            lastRect !== undefined &&
            lastRect.right <= viewportRect.right + 1 &&
            lastRect.left >= viewportRect.left - 1,
        };
      });
      await app.screenshot("narrow-providers-after-scrollbar-click");
      expect(afterScroll.scrollLeft).toBeGreaterThan(0);
      expect(afterScroll.lastProviderVisible).toBe(true);
    } finally {
      await runPromise(
        Effect.gen(function* () {
          const client = yield* rpcClient(T3_HOME, app.baseUrl ?? "");
          for (const provider of EXTRA_PROVIDERS) {
            yield* client["server.updateSettings"]({
              patch: {},
              providerInstanceMutation: {
                operation: "remove",
                instanceId: ProviderInstanceId.make(provider.id),
              },
            });
          }
        }).pipe(Effect.scoped),
      );
    }
  },
);
