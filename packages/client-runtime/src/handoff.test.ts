import { EnvironmentId, ProjectId, RunId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { ThreadHandoffError } from "@t3tools/contracts/peerLink";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { describe, expect, it } from "vite-plus/test";
import {
  resolveModelSwitchChange,
  resolvePendingHandoff,
  type HandoffTimelineRun,
} from "./handoff.ts";
import { handoffRequestProjectSelection, isHandoffProjectRequiredError } from "./handoffRequest.ts";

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

describe("handoffRequestProjectSelection", () => {
  const envB = EnvironmentId.make("env-b");
  const envC = EnvironmentId.make("env-c");
  const projectX = ProjectId.make("project-x");
  const projectY = ProjectId.make("project-y");
  const projectZ = ProjectId.make("project-z");

  it("drops a removed suggestion when multiple or zero matching projects remain", () => {
    expect(
      handoffRequestProjectSelection({
        item: { environmentId: envB, projectId: projectX },
        toLink: undefined,
        chosen: {
          environmentId: envB,
          projectId: null,
          projectSelectionRequired: true,
          missingSuggestedProjectId: projectX,
        },
        scratch: undefined,
      }),
    ).toEqual({ suggestedProject: undefined, needsProject: true });
    expect(
      handoffRequestProjectSelection({
        item: { environmentId: envB, projectId: projectX },
        toLink: undefined,
        chosen: {
          environmentId: envB,
          projectId: null,
          projectSelectionRequired: true,
        },
        scratch: undefined,
      }),
    ).toEqual({ suggestedProject: projectX, needsProject: false });
  });

  it("switches to the single remaining match only when the same suggested project is missing", () => {
    expect(
      handoffRequestProjectSelection({
        item: { environmentId: envB, projectId: projectX },
        toLink: undefined,
        chosen: {
          environmentId: envB,
          projectId: projectY,
          missingSuggestedProjectId: projectX,
        },
        scratch: undefined,
      }),
    ).toEqual({ suggestedProject: projectY, needsProject: false });
    expect(
      handoffRequestProjectSelection({
        item: { environmentId: envB, projectId: projectZ },
        toLink: undefined,
        chosen: {
          environmentId: envB,
          projectId: projectY,
          missingSuggestedProjectId: projectX,
        },
        scratch: undefined,
      }),
    ).toEqual({ suggestedProject: projectZ, needsProject: false });
  });

  it("keeps an existing suggestion even when it is not the repository match", () => {
    expect(
      handoffRequestProjectSelection({
        item: { environmentId: envB, projectId: projectX },
        toLink: undefined,
        chosen: {
          environmentId: envB,
          projectId: null,
          projectSelectionRequired: true,
        },
        scratch: undefined,
      }),
    ).toEqual({ suggestedProject: projectX, needsProject: false });
    expect(
      handoffRequestProjectSelection({
        item: { environmentId: envB, projectId: projectX },
        toLink: undefined,
        chosen: {
          environmentId: envB,
          projectId: projectY,
        },
        scratch: undefined,
      }),
    ).toEqual({ suggestedProject: projectX, needsProject: false });
    expect(
      handoffRequestProjectSelection({
        item: { environmentId: envB, projectId: projectX },
        toLink: { environmentId: envB },
        chosen: undefined,
        scratch: false,
      }),
    ).toEqual({ suggestedProject: projectX, needsProject: false });
  });

  it("clears the suggested project when another machine is picked", () => {
    expect(
      handoffRequestProjectSelection({
        item: { environmentId: envB, projectId: projectX },
        toLink: undefined,
        chosen: {
          environmentId: envC,
          projectId: null,
          projectSelectionRequired: true,
        },
        scratch: undefined,
      }),
    ).toEqual({ suggestedProject: undefined, needsProject: true });
  });

  it("recognizes only project_required handoff failures", () => {
    expect(
      isHandoffProjectRequiredError(
        new ThreadHandoffError({ reason: "project_required", message: "Pick one." }),
      ),
    ).toBe(true);
    expect(
      isHandoffProjectRequiredError(
        new ThreadHandoffError({ reason: "refused", message: "Already answered." }),
      ),
    ).toBe(false);
    expect(isHandoffProjectRequiredError(new Error("project_required"))).toBe(false);
  });
});
