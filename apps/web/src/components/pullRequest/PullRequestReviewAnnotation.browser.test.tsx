import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  PullRequestReviewThread,
  PullRequestThreadCommentsResult,
} from "@t3tools/contracts/pullRequest";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { registerCommands } from "~/shortcuts/dispatcher";
import { act, render } from "../../../test/render";
import { PendingReviewCommentCard, ReviewThreadCard } from "./PullRequestReviewAnnotation";
import { usePullRequestReviewStore } from "./pullRequestReviewStore";

const thread: PullRequestReviewThread = {
  id: "thread",
  path: "a.ts",
  line: 3,
  side: "right",
  isResolved: false,
  isOutdated: false,
  comments: [
    {
      id: "comment",
      author: { login: "reviewer", name: null, avatarUrl: null },
      body: "Rename this.",
      createdAt: "2026-09-01T00:00:00Z",
      url: null,
    },
  ],
};

it("keeps a review reply open and unsent on IME, held and modified keys", async () => {
  const onReply = vi.fn(async () => true);
  await using screen = await render(
    <ReviewThreadCard
      thread={thread}
      workspaceRoot="/workspace"
      canReply
      canResolve={false}
      canReact={false}
      environmentId={EnvironmentId.make("environment")}
      reference={{ projectId: ProjectId.make("project"), repository: "owner/repo", number: 1 }}
      completionScope={null}
      pending={false}
      onReply={onReply}
      onLoadMore={async () => null}
      canEditComment={() => false}
      onEditComment={async () => false}
      onToggleResolved={() => {}}
      onReacted={() => {}}
    />,
  );
  const heard: Array<{ key: string; consumed: boolean }> = [];
  using _observer = {
    [Symbol.dispose]: registerCommands(
      {},
      { observe: (event, consumed) => heard.push({ key: event.key, consumed }) },
    ),
  };
  const reply = () => screen.getByRole("textbox", { name: "Reply to this conversation" });
  await screen.getByRole("button", { name: "Reply", exact: true }).click();
  await reply().fill("Draft");

  for (const composing of [{ isComposing: true }, { keyCode: 229 }]) {
    for (const keys of [
      { key: "Escape" },
      { key: "Enter", ctrlKey: true },
      { key: "Enter", metaKey: true },
    ]) {
      const label = JSON.stringify({ ...keys, ...composing });
      const event = new KeyboardEvent("keydown", {
        ...keys,
        ...composing,
        bubbles: true,
        cancelable: true,
      });
      await act(() => reply().element().dispatchEvent(event));
      expect(event.defaultPrevented, label).toBe(false);
      // The pull requests page leaves on an Escape nothing consumed.
      expect(heard, label).toEqual([]);
      await expect.element(reply()).toHaveValue("Draft");
    }
  }

  for (const keys of [
    { key: "Escape", repeat: true },
    { key: "Escape", shiftKey: true },
    { key: "Enter", ctrlKey: true, repeat: true },
  ]) {
    const label = JSON.stringify(keys);
    const event = new KeyboardEvent("keydown", { ...keys, bubbles: true, cancelable: true });
    await act(() => reply().element().dispatchEvent(event));
    expect(event.defaultPrevented, label).toBe(true);
    expect(heard, label).toEqual([]);
    await expect.element(reply()).toHaveValue("Draft");
  }
  expect(onReply).not.toHaveBeenCalled();

  await userEvent.keyboard("{Escape}");
  await expect.element(reply()).not.toBeInTheDocument();
  expect(heard).toEqual([]);

  await screen.getByRole("button", { name: "Reply", exact: true }).click();
  await reply().fill("Draft");
  await userEvent.keyboard("{Control>}{Enter}{/Control}");
  expect(onReply).toHaveBeenCalledExactlyOnceWith("Draft");
});

it("lays a pending right-to-left comment out right to left, as its editor did", async () => {
  await using screen = await render(
    <PendingReviewCommentCard
      comment={{
        id: "pending",
        body: "يرجى إعادة تسمية `fetchUser` هنا.",
        path: "a.ts",
        position: { kind: "added", newLine: 3 },
      }}
      onRemove={() => {}}
    />,
  );
  const body = screen.getByText("يرجى إعادة تسمية `fetchUser` هنا.");
  await expect.element(body).toHaveAttribute("dir", "rtl");
});

it("keeps the indentation of a reply that opens with indented code", async () => {
  const onReply = vi.fn(async () => true);
  await using screen = await render(
    <ReviewThreadCard
      thread={thread}
      workspaceRoot="/workspace"
      canReply
      canResolve={false}
      canReact={false}
      environmentId={EnvironmentId.make("environment")}
      reference={{ projectId: ProjectId.make("project"), repository: "owner/repo", number: 1 }}
      completionScope={null}
      pending={false}
      onReply={onReply}
      onLoadMore={async () => null}
      canEditComment={() => false}
      onEditComment={async () => false}
      onToggleResolved={() => {}}
      onReacted={() => {}}
    />,
  );
  await screen.getByRole("button", { name: "Reply", exact: true }).click();
  await screen
    .getByRole("textbox", { name: "Reply to this conversation" })
    .fill("\n    const name = user.name;\n    return name;\n\n");
  await userEvent.keyboard("{Control>}{Enter}{/Control}");
  // Four leading spaces open an indented code block on the host.
  expect(onReply).toHaveBeenCalledExactlyOnceWith("    const name = user.name;\n    return name;");
});

it("keeps a reply typed while the previous one was sending", async () => {
  const sends: Array<(sent: boolean) => void> = [];
  const onReply = vi.fn(() => new Promise<boolean>((resolve) => sends.push(resolve)));
  await using screen = await render(
    <ReviewThreadCard
      thread={{ ...thread, id: "typing-while-sending" }}
      workspaceRoot="/workspace"
      canReply
      canResolve={false}
      canReact={false}
      environmentId={EnvironmentId.make("environment")}
      reference={{ projectId: ProjectId.make("project"), repository: "owner/repo", number: 1 }}
      completionScope={null}
      pending={false}
      onReply={onReply}
      onLoadMore={async () => null}
      canEditComment={() => false}
      onEditComment={async () => false}
      onToggleResolved={() => {}}
      onReacted={() => {}}
    />,
  );
  const reply = () => screen.getByRole("textbox", { name: "Reply to this conversation" });
  await screen.getByRole("button", { name: "Reply", exact: true }).click();
  await reply().fill("First");
  await userEvent.keyboard("{Control>}{Enter}{/Control}");
  await reply().fill("Second");
  await act(() => sends[0]?.(true));
  await expect.element(reply()).toHaveValue("Second");
  // The review store is what survives a reload.
  const savedReplies = () => Object.values(usePullRequestReviewStore.getState().commentBodies);
  expect(savedReplies()).toEqual(["Second"]);

  await userEvent.keyboard("{Control>}{Enter}{/Control}");
  await act(() => sends[1]?.(true));
  expect(onReply.mock.calls).toEqual([["First"], ["Second"]]);
  expect(savedReplies()).toEqual([]);
  await expect.element(reply()).not.toBeInTheDocument();
});

it("keeps the last page cursor open when a reply finishes before a terminal read", async () => {
  const reads: Array<(page: PullRequestThreadCommentsResult | null) => void> = [];
  const onLoadMore = vi.fn(
    () => new Promise<PullRequestThreadCommentsResult | null>((resolve) => reads.push(resolve)),
  );
  const onReply = vi.fn(async () => true);
  await using screen = await render(
    <ReviewThreadCard
      thread={{
        ...thread,
        id: "stale-terminal-read",
        commentCount: 11,
        nextCommentsCursor: "after-10",
      }}
      workspaceRoot="/workspace"
      canReply
      canResolve={false}
      canReact={false}
      environmentId={EnvironmentId.make("environment")}
      reference={{ projectId: ProjectId.make("project"), repository: "owner/repo", number: 1 }}
      completionScope={null}
      pending={false}
      onReply={onReply}
      onLoadMore={onLoadMore}
      canEditComment={() => false}
      onEditComment={async () => false}
      onToggleResolved={() => {}}
      onReacted={() => {}}
    />,
  );
  const loadMore = () => screen.getByRole("button", { name: "Load more comments" });
  await loadMore().click();
  expect(onLoadMore.mock.calls).toEqual([["after-10"]]);

  await screen.getByRole("button", { name: "Reply", exact: true }).click();
  await screen.getByRole("textbox", { name: "Reply to this conversation" }).fill("Reply 12");
  await userEvent.keyboard("{Control>}{Enter}{/Control}");
  expect(onReply).toHaveBeenCalledExactlyOnceWith("Reply 12");
  // Wait for the reply command to settle before resolving the stale terminal read.
  await expect
    .element(screen.getByRole("textbox", { name: "Reply to this conversation" }))
    .not.toBeInTheDocument();

  await act(() =>
    reads[0]?.({
      comments: [
        {
          id: "comment-11",
          author: { login: "reviewer", name: null, avatarUrl: null },
          body: "Comment 11",
          createdAt: "2026-09-01T00:01:00Z",
          url: null,
        },
      ],
      nextCursor: null,
    }),
  );
  await expect.element(screen.getByText("Comment 11")).toBeInTheDocument();
  await expect.element(loadMore()).toBeInTheDocument();

  await loadMore().click();
  expect(onLoadMore.mock.calls).toEqual([["after-10"], ["after-10"]]);
  await act(() =>
    reads[1]?.({
      comments: [
        {
          id: "comment-11",
          author: { login: "reviewer", name: null, avatarUrl: null },
          body: "Comment 11",
          createdAt: "2026-09-01T00:01:00Z",
          url: null,
        },
        {
          id: "comment-12",
          author: { login: "reviewer", name: null, avatarUrl: null },
          body: "Reply 12",
          createdAt: "2026-09-01T00:02:00Z",
          url: null,
        },
      ],
      nextCursor: null,
    }),
  );
  await expect.element(screen.getByText("Reply 12")).toBeInTheDocument();
  await expect.element(loadMore()).not.toBeInTheDocument();
});

it("reopens the terminal page cursor instead of restarting from the first page", async () => {
  const onLoadMore = vi
    .fn<(_cursor: string) => Promise<PullRequestThreadCommentsResult | null>>()
    .mockResolvedValueOnce({
      comments: [
        {
          id: "comment-110",
          author: { login: "reviewer", name: null, avatarUrl: null },
          body: "Comment 110",
          createdAt: "2026-09-01T00:10:00Z",
          url: null,
        },
      ],
      nextCursor: "after-110",
    })
    .mockResolvedValueOnce({
      comments: [
        {
          id: "comment-111",
          author: { login: "reviewer", name: null, avatarUrl: null },
          body: "Comment 111",
          createdAt: "2026-09-01T00:11:00Z",
          url: null,
        },
      ],
      nextCursor: null,
    })
    .mockResolvedValueOnce({
      comments: [
        {
          id: "comment-111",
          author: { login: "reviewer", name: null, avatarUrl: null },
          body: "Comment 111",
          createdAt: "2026-09-01T00:11:00Z",
          url: null,
        },
        {
          id: "comment-112",
          author: { login: "reviewer", name: null, avatarUrl: null },
          body: "Reply 112",
          createdAt: "2026-09-01T00:12:00Z",
          url: null,
        },
      ],
      nextCursor: null,
    });
  const onReply = vi.fn(async () => true);
  await using screen = await render(
    <ReviewThreadCard
      thread={{
        ...thread,
        id: "reopen-terminal-cursor",
        commentCount: 111,
        nextCommentsCursor: "after-10",
      }}
      workspaceRoot="/workspace"
      canReply
      canResolve={false}
      canReact={false}
      environmentId={EnvironmentId.make("environment")}
      reference={{ projectId: ProjectId.make("project"), repository: "owner/repo", number: 1 }}
      completionScope={null}
      pending={false}
      onReply={onReply}
      onLoadMore={onLoadMore}
      canEditComment={() => false}
      onEditComment={async () => false}
      onToggleResolved={() => {}}
      onReacted={() => {}}
    />,
  );
  const loadMore = () => screen.getByRole("button", { name: "Load more comments" });
  await loadMore().click();
  await loadMore().click();
  await expect.element(loadMore()).not.toBeInTheDocument();

  await screen.getByRole("button", { name: "Reply", exact: true }).click();
  await screen.getByRole("textbox", { name: "Reply to this conversation" }).fill("Reply 112");
  await userEvent.keyboard("{Control>}{Enter}{/Control}");
  await expect.element(loadMore()).toBeInTheDocument();

  await loadMore().click();
  expect(onLoadMore.mock.calls).toEqual([["after-10"], ["after-110"], ["after-110"]]);
  await expect.element(screen.getByText("Reply 112")).toBeInTheDocument();
  await expect.element(loadMore()).not.toBeInTheDocument();
});
