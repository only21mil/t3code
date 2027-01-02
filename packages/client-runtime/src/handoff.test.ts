import { ProviderThreadId, RunId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { describe, expect, it } from "vite-plus/test";
import {
  isRecoveredContextHandoff,
  resolveHandoffEndpoints,
  resolveModelSwitchChange,
  resolvePendingHandoff,
  type HandoffTimelineRun,
} from "./handoff.ts";

const from = ProviderInstanceId.make("codex_personal");
const to = ProviderInstanceId.make("claudeAgent");
const run = (
  id: string,
  ordinal: number,
  instanceId: ProviderInstanceId,
  model: string,
): HandoffTimelineRun => ({
  id: RunId.make(id),
  ordinal,
  providerInstanceId: instanceId,
  modelSelection: { instanceId, model },
});

const projection = {
  runs: [
    {
      ...run("source", 1, from, "source"),
      status: "completed",
      contextHandoffId: null,
      startedAt: "2026-10-11T00:00:00Z",
    },
  ],
  visibleTurnItems: [{ item: { type: "user_message" } }],
} as unknown as OrchestrationV2ThreadProjection;

describe("pending context handoff", () => {
  it("appears on selection, updates the destination, and disappears on returning", () => {
    expect(resolvePendingHandoff(projection, { instanceId: to, model: "first" }, [])).toEqual({
      from: [{ instanceId: from, model: "source" }],
      to: { instanceId: to, model: "first" },
    });
    expect(
      resolvePendingHandoff(projection, { instanceId: to, model: "second" }, [])?.to.model,
    ).toBe("second");
    expect(resolvePendingHandoff(projection, { instanceId: from, model: "source" }, [])).toBeNull();
    expect(resolvePendingHandoff(projection, { instanceId: from, model: "other" }, [])).toBeNull();
  });

  it("is none for a fresh session until its run starts", () => {
    const selection = { instanceId: to, model: "first" };
    // Armed by /clear, before the send.
    expect(resolvePendingHandoff(projection, selection, [], true)).toBeNull();
    const fresh = {
      ...run("fresh", 2, to, "first"),
      status: "starting",
      contextHandoffId: null,
      startedAt: null,
      freshContext: true,
    };
    const sent = {
      ...projection,
      runs: [...projection.runs, fresh],
    } as unknown as typeof projection;
    expect(resolvePendingHandoff(sent, selection, [])).toBeNull();
    // Cancelled before it started, it sent nothing, so the old conversation is still handed off.
    const cancelled = {
      ...projection,
      runs: [...projection.runs, { ...fresh, status: "cancelled" }],
    } as unknown as typeof projection;
    expect(resolvePendingHandoff(cancelled, selection, [])?.from).toEqual([
      { instanceId: from, model: "source" },
    ]);
    // A scheduled task's fresh run leaves the thread's conversation to hand off.
    const scheduled = {
      runs: sent.runs,
      visibleTurnItems: [
        ...projection.visibleTurnItems,
        { item: { type: "user_message", runId: fresh.id, scheduledTaskId: "task" } },
      ],
    } as unknown as typeof projection;
    expect(resolvePendingHandoff(scheduled, selection, [])?.from).toEqual([
      { instanceId: from, model: "source" },
    ]);
    // Once it starts, a switch away from it hands its conversation off as usual.
    const started = {
      ...projection,
      runs: [...projection.runs, { ...fresh, startedAt: "2026-10-11T00:01:00Z" }],
    } as unknown as typeof projection;
    expect(resolvePendingHandoff(started, { instanceId: from, model: "source" }, [])?.from).toEqual(
      [{ instanceId: to, model: "first" }],
    );
  });
});

describe("model switch change", () => {
  const selection = (model: string, options?: Record<string, string>) => ({
    instanceId: from,
    model,
    ...(options === undefined
      ? {}
      : { options: Object.entries(options).map(([id, value]) => ({ id, value })) }),
  });
  const providers = [
    {
      instanceId: from,
      models: ["gpt", "mini"].map((slug) => ({
        slug,
        capabilities: {
          optionDescriptors: [
            { id: "serviceTier", type: "select", options: [{ id: "fast", label: "Fast" }] },
            {
              id: "thought_level",
              type: "select",
              role: "reasoning",
              options: [
                { id: "medium", label: "Medium", isDefault: true },
                { id: "high", label: "High" },
              ],
            },
          ],
        },
      })),
    },
  ] as unknown as ServerProvider[];

  it("shows only what changed, reading an unset effort as the default", () => {
    expect(
      resolveModelSwitchChange(
        { from: selection("gpt"), to: selection("gpt", { thought_level: "high" }) },
        providers,
      ),
    ).toEqual({ modelChanged: false, effort: { from: "Medium", to: "High" } });
    expect(
      resolveModelSwitchChange({ from: selection("gpt"), to: selection("mini") }, providers),
    ).toEqual({ modelChanged: true, effort: null });
  });

  it("labels the default variant sentinel when the catalog lacks the model", () => {
    expect(
      resolveModelSwitchChange(
        {
          from: selection("retired", { variant: "t3:default" }),
          to: selection("retired", { variant: "high" }),
        },
        providers,
      ),
    ).toEqual({ modelChanged: false, effort: { from: "Default", to: "high" } });
  });
});

describe("recovered context and self-handoff endpoints", () => {
  const threadA = ProviderThreadId.make("provider-thread-a");
  const threadB = ProviderThreadId.make("provider-thread-b");
  const secondFrom = ProviderInstanceId.make("codex_work");

  it("identifies recovered context dividers by title or same provider thread", () => {
    expect(
      isRecoveredContextHandoff({
        title: "Recovered context",
        fromProviderThreadIds: [threadA],
        toProviderThreadId: threadB,
      }),
    ).toBe(true);
    expect(
      isRecoveredContextHandoff({
        title: null,
        fromProviderThreadIds: [threadA],
        toProviderThreadId: threadA,
      }),
    ).toBe(true);
    expect(
      isRecoveredContextHandoff({
        title: "Provider handoff",
        fromProviderThreadIds: [threadA],
        toProviderThreadId: threadB,
      }),
    ).toBe(false);
    expect(
      isRecoveredContextHandoff({
        title: "Imported context",
        fromProviderThreadIds: [],
        toProviderThreadId: threadA,
      }),
    ).toBe(false);
  });

  it("collapses identical self-handoff endpoints and unknown recovered source models", () => {
    const runs = [run("r1", 1, from, "showcase"), run("r2", 2, from, "showcase")];
    expect(
      resolveHandoffEndpoints(
        {
          runId: RunId.make("r2"),
          title: "Recovered context",
          fromProviderThreadIds: [threadA],
          toProviderThreadId: threadA,
          fromProviderInstanceIds: [from],
          toProviderInstanceId: from,
          fromModelSelections: [{ instanceId: from, model: "showcase" }],
          toModel: "showcase",
        },
        runs,
      ),
    ).toEqual({ from: [], to: { instanceId: from, model: "showcase" } });

    expect(
      resolveHandoffEndpoints(
        {
          runId: RunId.make("r2"),
          title: "Recovered context",
          fromProviderThreadIds: [threadA],
          toProviderThreadId: threadA,
          fromProviderInstanceIds: [from],
          toProviderInstanceId: from,
          fromModelSelections: [],
          toModel: " showcase ",
        },
        runs,
      ),
    ).toEqual({ from: [], to: { instanceId: from, model: " showcase " } });

    expect(
      resolveHandoffEndpoints(
        {
          runId: RunId.make("r2"),
          title: "Recovered context",
          fromProviderThreadIds: [threadA],
          toProviderThreadId: threadA,
          fromProviderInstanceIds: [from],
          toProviderInstanceId: from,
          fromModelSelections: [],
          toModel: "showcase",
        },
        [],
      ),
    ).toEqual({ from: [], to: { instanceId: from, model: "showcase" } });

    expect(
      resolveHandoffEndpoints(
        {
          runId: RunId.make("r2"),
          title: "Fork context",
          fromProviderThreadIds: [threadA],
          toProviderThreadId: threadB,
          fromProviderInstanceIds: [from],
          toProviderInstanceId: from,
          fromModelSelections: [{ instanceId: from, model: "showcase" }],
          toModel: "showcase",
        },
        runs,
      ),
    ).toEqual({ from: [], to: { instanceId: from, model: "showcase" } });
  });

  it("keeps distinct source endpoints across models, instances, and multiple sources", () => {
    const runs = [run("r1", 1, from, "model-a"), run("r2", 2, from, "model-b")];
    expect(
      resolveHandoffEndpoints(
        {
          runId: RunId.make("r2"),
          title: "Recovered context",
          fromProviderThreadIds: [threadA],
          toProviderThreadId: threadA,
          fromProviderInstanceIds: [from],
          toProviderInstanceId: from,
          fromModelSelections: [{ instanceId: from, model: "model-a" }],
          toModel: "model-b",
        },
        runs,
      ),
    ).toEqual({
      from: [{ instanceId: from, model: "model-a" }],
      to: { instanceId: from, model: "model-b" },
    });

    expect(
      resolveHandoffEndpoints(
        {
          runId: RunId.make("r2"),
          title: "Provider handoff",
          fromProviderThreadIds: [threadA],
          toProviderThreadId: threadB,
          fromProviderInstanceIds: [secondFrom],
          toProviderInstanceId: from,
          fromModelSelections: [{ instanceId: secondFrom, model: "showcase" }],
          toModel: "showcase",
        },
        runs,
      ),
    ).toEqual({
      from: [{ instanceId: secondFrom, model: "showcase" }],
      to: { instanceId: from, model: "showcase" },
    });

    expect(
      resolveHandoffEndpoints(
        {
          runId: RunId.make("r2"),
          title: "Recovered context",
          fromProviderThreadIds: [threadA],
          toProviderThreadId: threadA,
          fromProviderInstanceIds: [from],
          toProviderInstanceId: from,
          fromModelSelections: [{ instanceId: from, model: "model-a" }],
          toModel: undefined,
        },
        [],
      ),
    ).toEqual({
      from: [{ instanceId: from, model: "model-a" }],
      to: { instanceId: from, model: undefined },
    });

    expect(
      resolveHandoffEndpoints(
        {
          runId: RunId.make("r2"),
          title: "Provider handoff",
          fromProviderThreadIds: [threadA],
          toProviderThreadId: threadB,
          fromProviderInstanceIds: [from, secondFrom],
          toProviderInstanceId: from,
          fromModelSelections: [
            { instanceId: from, model: "showcase" },
            { instanceId: secondFrom, model: "showcase" },
          ],
          toModel: "showcase",
        },
        runs,
      ),
    ).toEqual({
      from: [
        { instanceId: from, model: "showcase" },
        { instanceId: secondFrom, model: "showcase" },
      ],
      to: { instanceId: from, model: "showcase" },
    });
  });
});
