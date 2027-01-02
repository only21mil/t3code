import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { type EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { INCOGNITO_BROWSER_PROFILE_ID } from "@t3tools/contracts/browserProfile";
import type { PreviewSessionSnapshot } from "@t3tools/contracts/preview";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import { type ClosedViewEntry, useClosedViewStore } from "./closedViewStore";

const refA = scopeThreadRef("env-1" as EnvironmentId, ThreadId.make("thread-A"));
const diff = (threadRef: typeof refA) =>
  ({ kind: "panel-tab", threadRef, surface: { kind: "diff", id: "diff" } }) as const;

beforeEach(() => {
  useClosedViewStore.setState({ entries: [] });
});

const snapshot: PreviewSessionSnapshot = {
  threadId: refA.threadId,
  tabId: "private-tab",
  profileId: INCOGNITO_BROWSER_PROFILE_ID,
  navStatus: { _tag: "Success", url: "https://private.example", title: "Private page" },
  canGoBack: false,
  canGoForward: false,
  updatedAt: "2026-10-06T17:00:00.000Z",
};

describe("closedViewStore", () => {
  it("keeps private tabs available in memory without saving their metadata", async () => {
    const store = useClosedViewStore.getState();
    const publicId = store.remember(diff(refA));
    const privateId = store.remember({ kind: "browser", threadRef: refA, snapshot });
    expect(useClosedViewStore.getState().entries.map((entry) => entry.id)).toEqual([
      privateId,
      publicId,
    ]);
    const { storage, name } = useClosedViewStore.persist.getOptions();
    const saved = JSON.stringify(await storage!.getItem(name!));
    expect(saved).not.toContain("private.example");
    expect(saved).not.toContain("Private page");
    await useClosedViewStore.persist.rehydrate();
    expect(useClosedViewStore.getState().entries.map((entry) => entry.id)).toEqual([publicId]);
  });

  it("removes private metadata and malformed entries from history saved by earlier versions", async () => {
    const store = useClosedViewStore.getState();
    const sideChatId = store.remember({
      kind: "panel-tab",
      threadRef: refA,
      // Saved before a side chat's tab became a `thread` surface.
      surface: { id: "side-chat:side", kind: "side-chat", threadId: "side" } as never,
    });
    const publicId = store.remember(diff(refA));
    const browserId = store.remember({
      kind: "browser",
      threadRef: refA,
      snapshot: {
        ...snapshot,
        tabId: "public-tab",
        profileId: "default",
        navStatus: { _tag: "Success", url: "https://public.example", title: "Public page" },
      },
    });
    store.remember({ kind: "browser", threadRef: refA, snapshot });
    const { storage, name } = useClosedViewStore.persist.getOptions();
    await storage!.setItem(name!, {
      state: {
        entries: [
          null,
          {},
          { kind: "browser" },
          { kind: "browser", snapshot: null },
          ...useClosedViewStore.getState().entries,
        ] as ClosedViewEntry[],
      },
      version: 0,
    });
    await useClosedViewStore.persist.rehydrate();
    expect(useClosedViewStore.persist.hasHydrated()).toBe(true);
    expect(useClosedViewStore.getState().entries.map((entry) => entry.id)).toEqual([
      browserId,
      publicId,
      sideChatId,
    ]);
    expect(useClosedViewStore.getState().entries.at(-1)).toMatchObject({
      surface: { id: "thread:side", kind: "thread", threadId: "side" },
    });
    const saved = JSON.stringify(await storage!.getItem(name!));
    expect(saved).not.toContain("private.example");
    expect(saved).not.toContain("Private page");
  });

  it("normalizes and deduplicates saved pull request IDs across repository casing", async () => {
    const upperId = "pull-request:project-a:github.com:PingDotGG%2FT3Code:4909";
    const lowerId = "pull-request:project-a:github.com:pingdotgg%2Ft3code:4909";
    const filler = Array.from({ length: 19 }, (_, index): ClosedViewEntry => ({
      id: `file-${index}`,
      kind: "panel-tab",
      threadRef: refA,
      surface: {
        kind: "file",
        id: `file:src/file-${index}.ts`,
        relativePath: `src/file-${index}.ts`,
        revealLine: null,
        revealRequestId: index,
      },
    }));

    const { storage, name } = useClosedViewStore.persist.getOptions();
    await storage!.setItem(name!, {
      version: 3,
      state: {
        entries: [
          {
            id: "pr-mixed",
            kind: "panel-tab",
            threadRef: refA,
            surface: {
              id: upperId,
              kind: "pull-request",
              projectId: "project-a",
              host: "GitHub.com",
              repository: "PingDotGG/T3Code",
              number: 4909,
            },
          },
          {
            id: "pr-lower-older",
            kind: "panel-tab",
            threadRef: refA,
            surface: {
              id: lowerId,
              kind: "pull-request",
              projectId: "project-a",
              host: "github.com",
              repository: "pingdotgg/t3code",
              number: 4909,
            },
          },
          ...filler,
        ],
      },
    });
    await useClosedViewStore.persist.rehydrate();

    const migrated = useClosedViewStore.getState().entries;
    expect(migrated).toHaveLength(20);
    expect(migrated[0]).toMatchObject({
      id: "pr-mixed",
      surface: {
        id: lowerId,
        host: "github.com",
        repository: "PingDotGG/T3Code",
        number: 4909,
      },
    });
    expect(migrated.at(-1)?.id).toBe("file-18");

    const reopenedId = useClosedViewStore.getState().remember({
      kind: "panel-tab",
      threadRef: refA,
      surface: {
        id: lowerId,
        kind: "pull-request",
        projectId: "project-a",
        host: "github.com",
        repository: "pingdotgg/t3code",
        number: 4909,
      },
    });
    const afterClose = useClosedViewStore.getState().entries;
    expect(afterClose).toHaveLength(20);
    expect(afterClose[0]?.id).toBe(reopenedId);
    expect(afterClose.at(-1)?.id).toBe("file-18");
  });
});
