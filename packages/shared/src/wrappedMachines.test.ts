import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { WrappedHistory } from "@t3tools/contracts/wrapped";
import { describe, expect, it } from "vite-plus/test";

import { wrappedMachines, type WrappedMachineSource } from "./wrappedMachines.ts";
import { buildWrappedReport } from "./wrappedReport.ts";

const SINCE = Date.parse("2026-06-01T00:00:00Z");

function historyWithSpend(
  models: WrappedHistory["models"],
  items: NonNullable<WrappedHistory["spend"]>["items"],
): WrappedHistory {
  return {
    threads: ["thread-1"],
    models,
    prompts: Array.from({ length: 20 }, (_, i) => ({
      t: 0,
      at: SINCE + i * 60_000,
      f: models[0]?.family ?? "claude",
      ...(models.length > 0 ? { m: 0 } : {}),
    })),
    settled: [],
    turns: [],
    tasks: [],
    spend: { since: SINCE, items },
  };
}

function source(id: string, history: WrappedHistory): WrappedMachineSource {
  return {
    environmentId: id as EnvironmentId,
    label: id,
    kind: "laptop",
    history,
    usage: null,
    hasUnreadAgents: false,
  };
}

describe("wrappedMachines", () => {
  it("deduplicates moved-thread spend across alternate model name spellings", () => {
    const oldServer = historyWithSpend(
      [
        { name: "Claude Opus 5.5", family: "claude" },
        { name: "GPT-6.3-Astra", family: "codex" },
        { name: "Gemini Neon", family: "gemini" },
        { name: "Gemini 3.8 Flash (High)", family: "gemini" },
      ],
      [
        { t: 0, m: 0, d: "claudeAgent", usd: 30 },
        { t: 0, m: 1, d: "codex", usd: 12 },
        { t: 0, m: 2, d: "antigravity", usd: 8 },
        { t: 0, m: 3, d: "antigravity", usd: 5 },
        { t: 0, d: "claudeAgent", usd: 4 },
      ],
    );
    const newServer = historyWithSpend(
      [
        { name: "Opus 5.5", family: "claude" },
        { name: "GPT-6.3 Astra", family: "codex" },
        { name: "Gemini 4 Neon", family: "gemini" },
        { name: "Gemini 3.8 Flash", family: "gemini" },
      ],
      [
        { t: 0, m: 0, d: "claudeAgent", usd: 50 },
        { t: 0, m: 1, d: "codex", usd: 10 },
        { t: 0, m: 2, d: "antigravity", usd: 15 },
        { t: 0, m: 3, d: "antigravity", usd: 7 },
        { t: 0, d: "claudeAgent", usd: 9 },
      ],
    );

    const report = buildWrappedReport([oldServer, newServer], "UTC");
    expect(report.spend?.totalUsd).toBe(93);

    const sources = [source("old-mac", oldServer), source("new-mac", newServer)];
    for (const ordered of [sources, sources.toReversed()]) {
      const machines = wrappedMachines(ordered);
      expect(machines).toBeDefined();
      expect(machines?.t3Usd).toBe(93);
      expect(machines?.usd).toBe(93);
      expect(machines?.list.map(({ id, t3Usd }) => ({ id, t3Usd }))).toEqual([
        { id: "new-mac", t3Usd: 81 },
        { id: "old-mac", t3Usd: 12 },
      ]);
    }
  });
});
