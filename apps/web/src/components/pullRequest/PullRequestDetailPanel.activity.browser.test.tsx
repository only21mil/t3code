import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  PullRequestActivity,
  PullRequestDetail,
  PullRequestRef,
} from "@t3tools/contracts/pullRequest";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { BackgroundThreadContext } from "~/components/chat/backgroundThread";
import "~/index.css";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { act, render } from "../../../test/render";

const harness = vi.hoisted(() => ({
  activityCalls: [] as number[],
  detailAtoms: new Map<
    number,
    Atom.Writable<AsyncResult.AsyncResult<PullRequestDetail, unknown>>
  >(),
  activityAtoms: new Map<
    number,
    Atom.Writable<AsyncResult.AsyncResult<PullRequestActivity, unknown>>
  >(),
  command: vi.fn(),
}));

vi.mock(import("~/hooks/useHandleNewThread"), () => ({
  useNewThreadHandler: (() => vi.fn()) as never,
}));
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
  readEnvironmentScope: () => true,
}));
vi.mock(import("~/state/sourceControlActions"), async (original) => ({
  ...(await original()),
  usePreparePullRequestThreadAction: (() => ({
    isAllowed: true,
    run: vi.fn(),
    error: null,
  })) as never,
}));
vi.mock(import("~/state/usePullRequestStack"), async (original) => ({
  ...(await original()),
  usePullRequestStack: (() => ({
    data: null,
    isFresh: true,
    isPending: false,
    error: null,
    refresh: vi.fn(),
  })) as never,
}));
vi.mock(import("~/state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => harness.command) as never,
}));
vi.mock(import("~/state/pullRequests"), async (original) => {
  const actual = await original();
  const { AsyncResult: AR, Atom: At } = await import("effect/reactivity");
  const idle = At.make(AR.initial<never, never>(false));
  const allowed = At.make(true);
  const reports = At.make(
    AR.success({
      items: [
        { number: 7, name: "Visual diff", markdown: null, htmlUpdatedAt: "2026-12-15T00:00:00Z" },
      ],
      hasNextPage: false,
    }),
  );
  const source = At.make(
    AR.success({
      html: `<script>fetch("data:,chart").catch(() => parent.parent.postMessage("chart ready", "*"))</script>`,
    }),
  );
  const getDetailAtom = (number: number) => {
    let atom = harness.detailAtoms.get(number);
    if (atom === undefined) {
      atom = At.make<AsyncResult.AsyncResult<PullRequestDetail, unknown>>(AR.initial(true));
      harness.detailAtoms.set(number, atom);
    }
    return atom;
  };
  const getActivityAtom = (number: number) => {
    let atom = harness.activityAtoms.get(number);
    if (atom === undefined) {
      atom = At.make<AsyncResult.AsyncResult<PullRequestActivity, unknown>>(AR.initial(true));
      harness.activityAtoms.set(number, atom);
    }
    return atom;
  };
  return {
    ...actual,
    pullRequestEnvironment: {
      ...actual.pullRequestEnvironment,
      detail: ((target: { readonly input: PullRequestRef }) =>
        getDetailAtom(target.input.number)) as never,
      activity: ((target: { readonly input: PullRequestRef }) => {
        harness.activityCalls.push(target.input.number);
        return getActivityAtom(target.input.number);
      }) as never,
      checks: (() => idle) as never,
      artifacts: (({ input }: { input: { html?: { number: number } } }) =>
        input.html?.number === 7 ? source : reports) as never,
      changeBreakdown: (() => idle) as never,
      linkedThreads: (() => idle) as never,
      update: {
        ...actual.pullRequestEnvironment.update,
        permissionAtom: () => allowed,
      },
    },
  };
});

import { PullRequestDetailPanel } from "./PullRequestDetailPanel";

const environmentId = EnvironmentId.make("environment");
const projectId = ProjectId.make("project");

const makeDetail = (number: number): PullRequestDetail => ({
  provider: SourceControlProviderKind.make("github"),
  projectId,
  projectTitle: "Project",
  workspaceRoot: "/workspace",
  repository: "owner/repo",
  number,
  title: `Pull request #${number}`,
  body: "Original description",
  url: `https://github.com/owner/repo/pull/${number}`,
  author: { login: "author", name: null, avatarUrl: null },
  viewer: "author",
  state: "open",
  isDraft: false,
  mergeability: "mergeable",
  additions: 1,
  deletions: 0,
  changedFiles: 1,
  headBranch: "feature",
  baseBranch: "main",
  createdAt: "2026-09-01T00:00:00Z",
  updatedAt: "2026-09-01T00:00:00Z",
  mergedAt: null,
  closedAt: null,
  reviewers: [],
  labels: [],
  checks: [],
  mergeCapabilities: { merge: false, squash: false, rebase: false },
  capabilities: {
    artifacts: true,
    diff: true,
    comment: true,
    search: true,
    actions: [],
    mergeMethods: [],
    review: { inlineComment: false, reply: false, resolve: false, verdicts: [] },
    reviewers: { request: false, listCandidates: false },
    edit: { changeRequest: true, comment: true },
  },
  viewerPermissions: {
    actions: [],
    comment: true,
    resolve: false,
    verdicts: [],
    requestReviewers: false,
  },
});

const makeActivity = (body: string): PullRequestActivity => ({
  comments: [
    {
      id: "comment-1",
      kind: "issue-comment",
      author: { login: "author", name: null, avatarUrl: null },
      body,
      createdAt: "2026-09-01T01:00:00Z",
      url: "https://github.com/owner/repo/pull/1#issuecomment-1",
      path: null,
      reviewState: null,
    },
  ],
  commentCount: 1,
  commentsTruncated: false,
  reviewThreads: [],
  commits: [],
  reactions: [],
});

const renderPanel = (number: number, background: boolean) => (
  <BackgroundThreadContext value={background}>
    <PullRequestDetailPanel
      environmentId={environmentId}
      reference={{
        projectId,
        host: "github.com",
        repository: "owner/repo",
        number,
      }}
      context="thread"
      shortcutsEnabled={false}
      getShortcutContext={() => ({
        terminalFocus: false,
        terminalOpen: false,
        previewFocus: false,
        previewOpen: false,
        isWeb: true,
        isDesktop: false,
      })}
    />
  </BackgroundThreadContext>
);

it("requires a preview click to run an HTML report in an isolated frame with connections blocked", async () => {
  harness.detailAtoms.set(
    7,
    Atom.make<AsyncResult.AsyncResult<PullRequestDetail, unknown>>(
      AsyncResult.success(makeDetail(7)),
    ),
  );
  await using screen = await render(renderPanel(7, false));
  await userEvent.click(screen.getByRole("button", { name: "Artifacts" }));
  await userEvent.click(screen.getByRole("button", { name: "Visual diff" }));
  await expect.element(screen.getByText(/<script>fetch/)).toBeVisible();
  await expect.element(screen.getByRole("link", { name: "Open on GitHub" })).toBeVisible();
  expect(screen.container.querySelector("iframe")).toBeNull();
  const ready = Promise.withResolvers<string>();
  const receive = (event: MessageEvent) => {
    if (event.data === "chart ready") ready.resolve(event.origin);
  };
  window.addEventListener("message", receive);
  try {
    await userEvent.click(screen.getByRole("button", { name: "Preview", exact: true }));
    expect(await ready.promise).toBe("null");
    await userEvent.click(screen.getByRole("button", { name: "Source", exact: true }));
    expect(screen.container.querySelector("iframe")).toBeNull();
  } finally {
    window.removeEventListener("message", receive);
  }
});

it("keeps an open comment editor mounted with its unsaved draft when backgrounding and returning, and clears retained activity on PR change", async () => {
  harness.activityCalls = [];
  harness.detailAtoms.clear();
  harness.activityAtoms.clear();
  harness.command.mockReset();

  const detail1 = makeDetail(1);
  const detail2 = makeDetail(2);
  const activity1 = makeActivity("Original comment body");
  const detailAtom1 = Atom.make<AsyncResult.AsyncResult<PullRequestDetail, unknown>>(
    AsyncResult.success(detail1),
  );
  const detailAtom2 = Atom.make<AsyncResult.AsyncResult<PullRequestDetail, unknown>>(
    AsyncResult.success(detail2),
  );
  const activityAtom1 = Atom.make<AsyncResult.AsyncResult<PullRequestActivity, unknown>>(
    AsyncResult.success(activity1),
  );
  const activityAtom2 = Atom.make<AsyncResult.AsyncResult<PullRequestActivity, unknown>>(
    AsyncResult.initial(true),
  );
  harness.detailAtoms.set(1, detailAtom1);
  harness.detailAtoms.set(2, detailAtom2);
  harness.activityAtoms.set(1, activityAtom1);
  harness.activityAtoms.set(2, activityAtom2);

  await using screen = await render(
    <div style={{ height: 600, width: 800 }}>{renderPanel(1, false)}</div>,
  );
  await expect.element(screen.getByText("Original comment body")).toBeVisible();
  expect(harness.activityCalls).toContain(1);

  await userEvent.click(screen.getByRole("button", { name: "Edit comment" }));
  const editor = screen.getByRole("textbox", { name: "Edit comment" });
  await expect.element(editor).toBeVisible();
  const editorElement = editor.element();
  await userEvent.fill(editor, "Original comment body + unsaved draft");
  await expect.element(editor).toHaveValue("Original comment body + unsaved draft");

  // Navigating to Settings/Usage marks the thread as backgrounded (loadActivity becomes false).
  harness.activityCalls = [];
  await screen.rerender(<div style={{ height: 600, width: 800 }}>{renderPanel(1, true)}</div>);
  // Network reads stay deferred while backgrounded, yet the editor stays mounted with its draft.
  expect(harness.activityCalls).toEqual([]);
  await expect.element(editor).toBeInTheDocument();
  expect(editor.element()).toBe(editorElement);
  await expect.element(editor).toHaveValue("Original comment body + unsaved draft");

  // Simulate the activity atom restarting as pending when returning to the visible thread.
  await act(() => {
    appAtomRegistry.set(activityAtom1, AsyncResult.initial(true));
  });
  await screen.rerender(<div style={{ height: 600, width: 800 }}>{renderPanel(1, false)}</div>);
  expect(harness.activityCalls).toContain(1);
  await expect.element(editor).toBeVisible();
  expect(editor.element()).toBe(editorElement);
  await expect.element(editor).toHaveValue("Original comment body + unsaved draft");

  // Settling the refreshed activity still preserves the mounted editor and draft.
  await act(() => {
    appAtomRegistry.set(activityAtom1, AsyncResult.success(activity1));
  });
  await expect.element(editor).toBeVisible();
  expect(editor.element()).toBe(editorElement);
  await expect.element(editor).toHaveValue("Original comment body + unsaved draft");

  // Switching to a different PR resets retained activity so PR #1's comment never leaks into PR #2.
  await screen.rerender(<div style={{ height: 600, width: 800 }}>{renderPanel(2, false)}</div>);
  await expect.element(screen.getByRole("heading", { name: "Pull request #2" })).toBeVisible();
  await expect.element(screen.getByText("Original comment body")).not.toBeInTheDocument();
});

it("resets scroll and ignores queued header-condense scroll events when switching PRs without a key", async () => {
  harness.detailAtoms.clear();
  harness.activityAtoms.clear();
  const longBody = Array.from(
    { length: 80 },
    (_, i) => `Paragraph ${i + 1}: ${"content ".repeat(12)}`,
  ).join("\n\n");
  harness.detailAtoms.set(
    11,
    Atom.make<AsyncResult.AsyncResult<PullRequestDetail, unknown>>(
      AsyncResult.success({ ...makeDetail(11), body: longBody }),
    ),
  );
  harness.detailAtoms.set(
    12,
    Atom.make<AsyncResult.AsyncResult<PullRequestDetail, unknown>>(
      AsyncResult.success({ ...makeDetail(12), body: longBody }),
    ),
  );
  harness.activityAtoms.set(
    11,
    Atom.make<AsyncResult.AsyncResult<PullRequestActivity, unknown>>(
      AsyncResult.success(makeActivity("PR 11 comment")),
    ),
  );
  harness.activityAtoms.set(
    12,
    Atom.make<AsyncResult.AsyncResult<PullRequestActivity, unknown>>(
      AsyncResult.success(makeActivity("PR 12 comment")),
    ),
  );

  await using screen = await render(
    <div style={{ height: 480, width: 640, display: "flex", flexDirection: "column" }}>
      {renderPanel(11, false)}
    </div>,
  );
  await expect.element(screen.getByText("PR 11 comment")).toBeVisible();
  await expect.element(screen.getByText(/Paragraph 1:/)).toBeVisible();

  const scroller11 = screen.container.querySelector<HTMLElement>(
    "[data-pull-request-summary-scroll]",
  );
  expect(scroller11).not.toBeNull();
  const isFoldInert = () => {
    const fold = [...screen.container.querySelectorAll("[data-workspace-scroll-swap]")].at(-1);
    expect(fold).toBeDefined();
    expect(fold!.textContent).toContain("Pull request #");
    return fold!.hasAttribute("inert");
  };
  const renderSized = (number: number) => (
    <div style={{ height: 480, width: 640, display: "flex", flexDirection: "column" }}>
      {renderPanel(number, false)}
    </div>
  );

  // Start expanded before scrolling.
  expect(isFoldInert()).toBe(false);
  expect(scroller11!.scrollHeight).toBeGreaterThan(scroller11!.clientHeight + 600);

  // 1) Immediate switch before PR #11's scroll event fires.
  scroller11!.scrollTop = 600;
  await screen.rerender(renderSized(12));
  await expect.element(screen.getByRole("heading", { name: "Pull request #12" })).toBeVisible();

  const scroller12 = screen.container.querySelector<HTMLElement>(
    "[data-pull-request-summary-scroll]",
  );
  expect(scroller12).not.toBeNull();
  expect(scroller12).not.toBe(scroller11);
  expect(scroller12!.scrollTop).toBe(0);
  expect(isFoldInert()).toBe(false);

  // Even a late scroll event dispatched on the detached PR #11 scroller must not affect PR #12.
  await act(() => {
    scroller11!.dispatchEvent(new Event("scroll", { bubbles: false }));
  });
  expect(scroller12!.scrollTop).toBe(0);
  expect(isFoldInert()).toBe(false);

  // 2) Condense PR #11 so compensation writes scrollTop (queueing a programmatic scroll event),
  // then immediately switch to PR #12 before that queued scroll event fires.
  await screen.rerender(renderSized(11));
  await expect.element(screen.getByRole("heading", { name: "Pull request #11" })).toBeVisible();
  const scroller11Again = screen.container.querySelector<HTMLElement>(
    "[data-pull-request-summary-scroll]",
  );
  expect(scroller11Again).not.toBeNull();
  await act(() => {
    scroller11Again!.scrollTop = 600;
    scroller11Again!.dispatchEvent(new Event("scroll", { bubbles: false }));
  });
  expect(isFoldInert()).toBe(true);
  const compensatedScrollTop = scroller11Again!.scrollTop;
  expect(compensatedScrollTop).toBeGreaterThan(0);
  expect(compensatedScrollTop).toBeLessThan(600);

  await screen.rerender(renderSized(12));
  await expect.element(screen.getByRole("heading", { name: "Pull request #12" })).toBeVisible();
  const scroller12Again = screen.container.querySelector<HTMLElement>(
    "[data-pull-request-summary-scroll]",
  );
  expect(scroller12Again).not.toBeNull();
  expect(scroller12Again).not.toBe(scroller11Again);
  await act(() => {
    scroller11Again!.dispatchEvent(new Event("scroll", { bubbles: false }));
  });
  expect(scroller12Again!.scrollTop).toBe(0);
  expect(isFoldInert()).toBe(false);

  // 3) Switching back to PR #11 restores its condensed header and saved scroll position.
  await screen.rerender(renderSized(11));
  await expect.element(screen.getByRole("heading", { name: "Pull request #11" })).toBeVisible();
  await vi.waitFor(() => {
    expect(isFoldInert()).toBe(true);
    const scroller11Restored = screen.container.querySelector<HTMLElement>(
      "[data-pull-request-summary-scroll]",
    );
    expect(scroller11Restored).not.toBeNull();
    expect(scroller11Restored!.scrollTop).toBeGreaterThan(0);
  });
});
