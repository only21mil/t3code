import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProjectId, ThreadId, type RunId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import { assert, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ThreadIssueService from "../orchestration-v2/ThreadIssueService.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as WorkflowForge from "./WorkflowForge.ts";
import * as WorkflowAgentThreads from "./WorkflowAgentThreads.ts";
import { WorkflowAgents } from "./WorkflowAgents.ts";

const run = (
  id: string,
  ordinal: number,
  output?: unknown,
  status: OrchestrationV2Run["status"] = "completed",
) =>
  ({
    id,
    ordinal,
    status,
    outputSchema: {},
    ...(output === undefined ? {} : { output: { value: output } }),
    activeAttemptId: null,
  }) as unknown as OrchestrationV2Run;

it.effect("accepts output submitted by a later local turn during quiet", () =>
  Effect.gen(function* () {
    const first = run("turn-1", 1);
    const firstWithOutput = run("turn-1", 1, { answer: "accepted" });
    const second = run("turn-2", 2);
    let waits = 0;
    const threads = {
      getThreadShell: () =>
        Effect.succeed({ projectId: ProjectId.make("project-1"), linkedPullRequests: [] }),
      prepareRun: () => Effect.void,
      waitForThread: (input: ThreadManagement.ThreadManagementWaitInput) =>
        Effect.sync(() => {
          waits++;
          if (waits === 1)
            return { threadId: ThreadId.make("thread-1"), run: first, timedOut: false };
          if (waits === 2)
            return { threadId: ThreadId.make("thread-1"), run: first, timedOut: true };
          if (waits === 3)
            return { threadId: ThreadId.make("thread-1"), run: second, timedOut: false };
          if (waits === 4)
            return { threadId: ThreadId.make("thread-1"), run: firstWithOutput, timedOut: false };
          throw new Error(`unexpected wait for ${input.runId ?? "latest"}`);
        }),
      getThreadRecords: () => Effect.succeed({ messages: [], turnItems: [], providerTurns: [] }),
    } as unknown as ThreadManagement.ThreadManagementService["Service"];
    const agents = yield* WorkflowAgents.pipe(
      Effect.provide(WorkflowAgentThreads.layer),
      Effect.provideService(ThreadManagement.ThreadManagementService, threads),
      Effect.provideService(ThreadLaunch.ThreadLaunchService, {
        prepareRun: () => Effect.void,
      } as never),
      Effect.provideService(ProjectService.ProjectService, {} as never),
      Effect.provideService(ProviderRegistry.ProviderRegistry, {} as never),
      Effect.provideService(ServerSettings.ServerSettingsService, {} as never),
      Effect.provideService(ServerEnvironment.ServerEnvironment, {
        getEnvironmentId: Effect.succeed("local"),
      } as never),
      Effect.provideService(ThreadIssueService.ThreadIssueService, {} as never),
      Effect.provideService(WorkflowForge.WorkflowForge, {} as never),
      Effect.provideService(PeerMcpClient.PeerMcpClient, {} as never),
      Effect.provideService(PeerLinks.PeerLinks, {} as never),
    );
    const result = yield* agents.result(
      { threadId: "thread-1", turnId: "turn-1" as RunId, startedAt: undefined },
      { quiet: Duration.millis(1) },
    );
    assert.deepStrictEqual(result.output, { answer: "accepted" });
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("keeps waiting on the owed run while a later turn is active", () =>
  Effect.gen(function* () {
    const first = run("turn-1", 1);
    const firstWithOutput = run("turn-1", 1, { answer: "accepted" });
    const second = run("turn-2", 2, undefined, "running");
    let waits = 0;
    const threads = {
      getThreadShell: () =>
        Effect.succeed({ projectId: ProjectId.make("project-1"), linkedPullRequests: [] }),
      prepareRun: () => Effect.void,
      waitForThread: (input: ThreadManagement.ThreadManagementWaitInput) =>
        Effect.sync(() => {
          waits++;
          if (waits === 1)
            return { threadId: ThreadId.make("thread-1"), run: first, timedOut: false };
          if (waits === 2)
            return { threadId: ThreadId.make("thread-1"), run: first, timedOut: true };
          if (waits === 3)
            return { threadId: ThreadId.make("thread-1"), run: second, timedOut: true };
          if (waits === 4)
            return { threadId: ThreadId.make("thread-1"), run: firstWithOutput, timedOut: false };
          throw new Error(`unexpected wait for ${input.runId ?? "latest"}`);
        }),
      getThreadRecords: () => Effect.succeed({ messages: [], turnItems: [], providerTurns: [] }),
    } as unknown as ThreadManagement.ThreadManagementService["Service"];
    const agents = yield* WorkflowAgents.pipe(
      Effect.provide(WorkflowAgentThreads.layer),
      Effect.provideService(ThreadManagement.ThreadManagementService, threads),
      Effect.provideService(ThreadLaunch.ThreadLaunchService, {
        prepareRun: () => Effect.void,
      } as never),
      Effect.provideService(ProjectService.ProjectService, {} as never),
      Effect.provideService(ProviderRegistry.ProviderRegistry, {} as never),
      Effect.provideService(ServerSettings.ServerSettingsService, {} as never),
      Effect.provideService(ServerEnvironment.ServerEnvironment, {
        getEnvironmentId: Effect.succeed("local"),
      } as never),
      Effect.provideService(ThreadIssueService.ThreadIssueService, {} as never),
      Effect.provideService(WorkflowForge.WorkflowForge, {} as never),
      Effect.provideService(PeerMcpClient.PeerMcpClient, {} as never),
      Effect.provideService(PeerLinks.PeerLinks, {} as never),
    );
    const result = yield* agents.result(
      { threadId: "thread-1", turnId: "turn-1" as RunId, startedAt: undefined },
      { quiet: Duration.millis(1) },
    );
    assert.deepStrictEqual(result.output, { answer: "accepted" });
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);
