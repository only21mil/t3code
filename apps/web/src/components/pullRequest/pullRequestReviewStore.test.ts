import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { PullRequestRef } from "@t3tools/contracts/pullRequest";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  hasAnyLegacyPullRequestReviewDraft,
  hasPullRequestReviewDraft,
  hasPullRequestReviewInProgress,
  legacyPullRequestReviewKey,
  type PendingReviewComment,
  pullRequestReviewKey,
  resolveSoleEnvironmentId,
  usePullRequestReviewStore,
} from "./pullRequestReviewStore";
import { createMemoryStorage } from "../../lib/storage";

function comment(id: string, body = id): PendingReviewComment {
  return { id, body, path: "src/app.ts", position: { kind: "added", newLine: 1 } };
}

describe("pull request review drafts", () => {
  beforeEach(() => {
    usePullRequestReviewStore.setState({ drafts: {}, summaries: {}, commentBodies: {} });
  });

  it("recovers legacy drafts into one environment and keeps other environments isolated", async () => {
    const reference: PullRequestRef = {
      projectId: ProjectId.make("project-1"),
      host: "GitHub.com",
      repository: "Acme/App",
      number: 7,
    };
    const envA = EnvironmentId.make("env-a");
    const envB = EnvironmentId.make("env-b");
    const keyA = pullRequestReviewKey(envA, reference);
    const keyB = pullRequestReviewKey(envB, reference);
    const legacyKey = legacyPullRequestReviewKey(reference);
    expect(legacyKey).toBe(JSON.stringify(["project-1", "github.com", "acme/app", 7]));
    expect(keyA).not.toBe(keyB);
    expect(
      pullRequestReviewKey(envA, {
        ...reference,
        host: "github.com",
        repository: "acme/app",
      }),
    ).toBe(keyA);

    const storageKey = "t3code:pull-request-review-drafts:v1";
    const memoryStorage = createMemoryStorage();
    memoryStorage.setItem(
      storageKey,
      JSON.stringify({
        state: {
          drafts: { [legacyKey]: [comment("legacy-line")] },
          summaries: { [legacyKey]: "Legacy summary" },
          commentBodies: { [legacyKey]: "Legacy comment" },
        },
        version: 0,
      }),
    );
    vi.stubGlobal("localStorage", memoryStorage);
    vi.resetModules();
    try {
      const { usePullRequestReviewStore: store } = await import("./pullRequestReviewStore");

      // Before adoption, neither server sees the ambiguous legacy draft as its own.
      expect(store.getState().drafts[keyA]).toBeUndefined();
      expect(store.getState().summaries[keyA]).toBeUndefined();
      expect(store.getState().commentBodies[keyA]).toBeUndefined();
      expect(store.getState().drafts[keyB]).toBeUndefined();
      expect(store.getState().summaries[keyB]).toBeUndefined();
      expect(store.getState().commentBodies[keyB]).toBeUndefined();
      expect(hasPullRequestReviewDraft(store.getState(), legacyKey)).toBe(true);
      expect(hasPullRequestReviewInProgress(store.getState(), legacyKey)).toBe(true);

      // Moving the legacy draft to env-a makes it visible and editable only there.
      store.getState().adoptLegacyDraft(envA, reference);
      expect(store.getState().drafts[keyA]).toEqual([comment("legacy-line")]);
      expect(store.getState().summaries[keyA]).toBe("Legacy summary");
      expect(store.getState().commentBodies[keyA]).toBe("Legacy comment");
      expect(store.getState().drafts[keyB]).toBeUndefined();
      expect(store.getState().summaries[keyB]).toBeUndefined();
      expect(store.getState().commentBodies[keyB]).toBeUndefined();
      expect(hasPullRequestReviewDraft(store.getState(), legacyKey)).toBe(false);
      expect(hasPullRequestReviewInProgress(store.getState(), legacyKey)).toBe(false);

      store.getState().setSummary(keyA, "Edited legacy summary");
      store.getState().setCommentBody(keyA, "Edited legacy comment");

      const saved = JSON.parse(String(memoryStorage.getItem(storageKey))) as {
        state: {
          drafts: Record<string, ReadonlyArray<PendingReviewComment>>;
          summaries: Record<string, string>;
          commentBodies: Record<string, string>;
        };
      };
      expect(saved.state.drafts[legacyKey]).toBeUndefined();
      expect(saved.state.summaries[legacyKey]).toBeUndefined();
      expect(saved.state.commentBodies[legacyKey]).toBeUndefined();
      expect(saved.state.drafts[keyA]).toEqual([comment("legacy-line")]);
      expect(saved.state.summaries[keyA]).toBe("Edited legacy summary");
      expect(saved.state.commentBodies[keyA]).toBe("Edited legacy comment");
      expect(saved.state.drafts[keyB]).toBeUndefined();

      // Reload keeps the migrated draft exclusively under env-a.
      vi.resetModules();
      const { usePullRequestReviewStore: reloaded } = await import("./pullRequestReviewStore");
      expect(reloaded.getState().drafts[keyA]).toEqual([comment("legacy-line")]);
      expect(reloaded.getState().summaries[keyA]).toBe("Edited legacy summary");
      expect(reloaded.getState().commentBodies[keyA]).toBe("Edited legacy comment");
      expect(reloaded.getState().drafts[keyB]).toBeUndefined();
      expect(reloaded.getState().drafts[legacyKey]).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("migrates all legacy 4-part keys without duplicating or touching scoped keys", async () => {
    const envA = EnvironmentId.make("env-a");
    const envB = EnvironmentId.make("env-b");
    const pr7: PullRequestRef = {
      projectId: ProjectId.make("project-1"),
      host: "github.com",
      repository: "acme/app",
      number: 7,
    };
    const pr9: PullRequestRef = {
      projectId: ProjectId.make("project-2"),
      repository: "acme/other",
      number: 9,
    };
    const key7A = pullRequestReviewKey(envA, pr7);
    const key9A = pullRequestReviewKey(envA, pr9);
    const key7B = pullRequestReviewKey(envB, pr7);
    const replyKey = JSON.stringify([envB, "project-1", "github.com", "acme/app", 7, "thread-1"]);
    const legacy7 = JSON.stringify(["project-1", "GitHub.com", "Acme/App", 7]);
    const legacy9 = legacyPullRequestReviewKey(pr9);
    const unknownComment = { ...comment("unknown"), position: { kind: "added", newLine: null } };

    const storageKey = "t3code:pull-request-review-drafts:v1";
    const memoryStorage = createMemoryStorage();
    memoryStorage.setItem(
      storageKey,
      JSON.stringify({
        state: {
          drafts: {
            [legacy7]: [comment("dup"), comment("old-7"), unknownComment],
            [key7A]: [comment("dup"), comment("new-7")],
            [key7B]: [comment("from-b")],
          },
          summaries: {
            [legacy7]: "Legacy 7",
            [key7A]: "New 7",
            [legacy9]: "Legacy 9",
          },
          commentBodies: {
            [legacy7]: "Legacy comment 7",
            [replyKey]: "Reply on B",
          },
        },
        version: 0,
      }),
    );
    vi.stubGlobal("localStorage", memoryStorage);
    vi.resetModules();
    try {
      const { usePullRequestReviewStore: store } = await import("./pullRequestReviewStore");
      expect(hasAnyLegacyPullRequestReviewDraft(store.getState())).toBe(true);

      store.getState().adoptLegacyDraftsForEnvironment(envA);
      const state = store.getState();

      expect(hasAnyLegacyPullRequestReviewDraft(state)).toBe(false);
      expect(state.drafts[key7A]).toEqual([comment("dup"), comment("new-7"), comment("old-7")]);
      expect(state.summaries[key7A]).toBe("New 7\n\nLegacy 7");
      expect(state.summaries[key9A]).toBe("Legacy 9");
      expect(state.commentBodies[key7A]).toBe("Legacy comment 7");
      expect(state.drafts[key7B]).toEqual([comment("from-b")]);
      expect(state.commentBodies[replyKey]).toBe("Reply on B");

      const saved = JSON.parse(String(memoryStorage.getItem(storageKey))) as {
        state: { unrestored?: unknown };
      };
      expect(saved.state.unrestored).toEqual([{ drafts: { [legacy7]: [unknownComment] } }]);
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("only auto-migrates when a sole environment is confirmed and primary is settled", () => {
    const primary = EnvironmentId.make("env-primary");
    const remote = EnvironmentId.make("env-remote");
    const primaryEntry = { target: { _tag: "PrimaryConnectionTarget" } };
    const remoteEntry = { target: { _tag: "DirectConnectionTarget" } };

    expect(resolveSoleEnvironmentId({ isReady: false, entries: new Map() }, true)).toBeNull();
    expect(
      resolveSoleEnvironmentId({ isReady: true, entries: new Map([[remote, remoteEntry]]) }, true),
    ).toBeNull();
    expect(
      resolveSoleEnvironmentId({ isReady: true, entries: new Map([[remote, remoteEntry]]) }, false),
    ).toBe(remote);
    expect(
      resolveSoleEnvironmentId(
        { isReady: true, entries: new Map([[primary, primaryEntry]]) },
        true,
      ),
    ).toBe(primary);
    expect(
      resolveSoleEnvironmentId(
        {
          isReady: true,
          entries: new Map([
            [primary, primaryEntry],
            [remote, remoteEntry],
          ]),
        },
        true,
      ),
    ).toBeNull();
  });

  it("removes only the line comments included in a submitted snapshot", () => {
    const store = usePullRequestReviewStore.getState();
    store.addComment("review-a", comment("submitted"));
    const submittedIds =
      usePullRequestReviewStore.getState().drafts["review-a"]?.map((entry) => entry.id) ?? [];

    usePullRequestReviewStore.getState().addComment("review-a", comment("added-in-flight"));
    usePullRequestReviewStore.getState().removeComments("review-a", submittedIds);

    expect(usePullRequestReviewStore.getState().drafts["review-a"]).toEqual([
      comment("added-in-flight"),
    ]);
  });

  it("does not clear a summary revised while submission is in flight", () => {
    const store = usePullRequestReviewStore.getState();
    store.setSummary("review-a", "Submitted body");
    usePullRequestReviewStore.getState().setSummary("review-a", "Revised body");
    usePullRequestReviewStore.getState().clearSummary("review-a", "Submitted body");

    expect(usePullRequestReviewStore.getState().summaries["review-a"]).toBe("Revised body");
  });

  // regression: #42078 line comments and the summary were lost when the window reloaded
  it("keeps unsubmitted line comments, the summary and a comment across a reload", async () => {
    vi.stubGlobal("localStorage", createMemoryStorage());
    vi.useFakeTimers();
    vi.resetModules();
    try {
      const before = await import("./pullRequestReviewStore");
      before.usePullRequestReviewStore.getState().addComment("review-a", comment("drafted"));
      before.usePullRequestReviewStore.getState().setSummary("review-a", "Drafted summary");
      before.usePullRequestReviewStore.getState().setCommentBody("review-a", "Drafted comment");
      await vi.runAllTimersAsync();

      vi.resetModules();
      const after = await import("./pullRequestReviewStore");
      await vi.runAllTimersAsync();

      expect(after.usePullRequestReviewStore.getState().drafts["review-a"]).toEqual([
        comment("drafted"),
      ]);
      expect(after.usePullRequestReviewStore.getState().summaries["review-a"]).toBe(
        "Drafted summary",
      );
      expect(after.usePullRequestReviewStore.getState().commentBodies["review-a"]).toBe(
        "Drafted comment",
      );
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("syncs review drafts across tabs without overwriting another tab's saves", async () => {
    const storageKey = "t3code:pull-request-review-drafts:v1";
    const sharedStorage = createMemoryStorage();
    vi.stubGlobal("localStorage", sharedStorage);
    vi.stubGlobal("window", new EventTarget());
    vi.resetModules();
    try {
      const thisTab = await import("./pullRequestReviewStore");
      vi.resetModules();
      const otherTab = await import("./pullRequestReviewStore");

      otherTab.usePullRequestReviewStore.getState().addComment("review-b", comment("from-b"));
      otherTab.usePullRequestReviewStore.getState().setSummary("review-b", "Summary B");
      otherTab.usePullRequestReviewStore.getState().setCommentBody("review-b", "Comment B");
      window.dispatchEvent(Object.assign(new Event("storage"), { key: storageKey }));

      thisTab.usePullRequestReviewStore.getState().setCommentBody("review-a", "Comment A");

      const saved = JSON.parse(String(sharedStorage.getItem(storageKey))) as {
        state: unknown;
      };
      expect(saved.state).toEqual({
        drafts: { "review-b": [comment("from-b")] },
        summaries: { "review-b": "Summary B" },
        commentBodies: { "review-b": "Comment B", "review-a": "Comment A" },
      });

      sharedStorage.removeItem(storageKey);
      window.dispatchEvent(Object.assign(new Event("storage"), { key: null }));
      const cleared = thisTab.usePullRequestReviewStore.getState();
      expect({
        drafts: cleared.drafts,
        summaries: cleared.summaries,
        commentBodies: cleared.commentBodies,
      }).toEqual({ drafts: {}, summaries: {}, commentBodies: {} });
      expect(sharedStorage.getItem(storageKey)).toBeNull();
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  const storageKey = "t3code:pull-request-review-drafts:v1";
  const unknownComment = { ...comment("unknown"), position: { kind: "added", newLine: null } };
  const partlyRestorable = JSON.stringify({
    state: {
      drafts: { "review-a": [comment("kept"), unknownComment] },
      summaries: { "review-a": "Summary A" },
      commentBodies: {},
    },
    version: 0,
  });
  const malformedCollection = JSON.stringify({
    state: { drafts: null, summaries: { "review-a": "Summary A" }, commentBodies: {} },
    version: 0,
  });
  const unreadableSummary = JSON.stringify({
    state: { drafts: {}, summaries: { "review-a": { text: "unsent" } }, commentBodies: {} },
    version: 0,
  });
  const versionless = JSON.stringify({
    state: { drafts: {}, summaries: { "review-a": "Summary A" }, commentBodies: {} },
  });
  const otherVersion = JSON.stringify({ state: { reviews: [] }, version: 2 });

  it.each([
    {
      name: "writes back a comment it could not restore",
      stored: partlyRestorable,
      room: 1000,
      restored: { "review-a": "Summary A" },
      saved: {
        state: {
          drafts: { "review-a": [comment("kept")] },
          summaries: { "review-a": "Summary A", "review-b": "Summary B" },
          commentBodies: {},
          unrestored: [{ drafts: { "review-a": [unknownComment] } }],
        },
        version: 0,
      },
    },
    {
      name: "keeps a summary it could not restore when that pull request is edited",
      stored: unreadableSummary,
      edit: "review-a",
      room: 1000,
      restored: {},
      saved: {
        state: {
          drafts: {},
          summaries: { "review-a": "Summary B" },
          commentBodies: {},
          unrestored: [{ summaries: { "review-a": { text: "unsent" } } }],
        },
        version: 0,
      },
    },
    {
      name: "restores a value stored without a version",
      stored: versionless,
      room: 1000,
      restored: { "review-a": "Summary A" },
      saved: {
        state: {
          drafts: {},
          summaries: { "review-a": "Summary A", "review-b": "Summary B" },
          commentBodies: {},
        },
        version: 0,
      },
    },
    {
      name: "keeps the drafts beside a collection it could not restore",
      stored: malformedCollection,
      room: 1000,
      restored: { "review-a": "Summary A" },
      saved: {
        state: {
          drafts: {},
          summaries: { "review-a": "Summary A", "review-b": "Summary B" },
          commentBodies: {},
          unrestored: [{ drafts: null }],
        },
        version: 0,
      },
    },
    {
      name: "writes back a value of another version",
      stored: otherVersion,
      room: 1000,
      restored: {},
      saved: {
        state: {
          drafts: {},
          summaries: { "review-b": "Summary B" },
          commentBodies: {},
          unrestored: [otherVersion],
        },
        version: 0,
      },
    },
    {
      name: "leaves the stored value alone when storage has no room for both",
      stored: partlyRestorable,
      room: 10,
      restored: { "review-a": "Summary A" },
      saved: JSON.parse(partlyRestorable) as unknown,
    },
  ])("saving a draft $name", async ({ stored, edit = "review-b", room, restored, saved }) => {
    const values = new Map([[storageKey, stored]]);
    const quota = stored.length + room;
    vi.stubGlobal("localStorage", {
      getItem: (name: string) => values.get(name) ?? null,
      setItem: (name: string, value: string) => {
        if (value.length > quota) throw new Error("QuotaExceededError");
        values.set(name, value);
      },
      removeItem: (name: string) => void values.delete(name),
    });
    vi.resetModules();
    try {
      const { usePullRequestReviewStore: store } = await import("./pullRequestReviewStore");
      expect(store.getState().summaries).toEqual(restored);
      store.getState().setSummary(edit, "Summary B");

      expect(store.getState().summaries[edit]).toBe("Summary B");
      expect([...values.keys()]).toEqual([storageKey]);
      expect(JSON.parse(String(values.get(storageKey)))).toEqual(saved);

      vi.resetModules();
      const { usePullRequestReviewStore: reloaded } = await import("./pullRequestReviewStore");
      const kept = room > 100 ? { ...restored, [edit]: "Summary B" } : restored;
      expect(reloaded.getState().summaries).toEqual(kept);
      reloaded.getState().setSummary(edit, "Summary B");
      expect(JSON.parse(String(values.get(storageKey)))).toEqual(saved);
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });
});
