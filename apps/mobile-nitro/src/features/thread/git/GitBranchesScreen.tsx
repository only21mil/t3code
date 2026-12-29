import { useAtomValue } from "@effect/atom-react";
import { resolveCheckoutBranch } from "@t3tools/client-runtime/checkout-branch";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  INITIAL_BRANCH_REF_CURSORS,
  nextBranchRefCursors,
  summarizeBranchRefPages,
} from "@t3tools/client-runtime/state/vcs";
import { trimAsciiWhitespace } from "@t3tools/contracts/baseSchemas";
import type { VcsListRefsResult } from "@t3tools/contracts/git";
import { sanitizeNewRefName } from "@t3tools/shared/git";
import * as Atom from "effect/reactivity/Atom";
import type * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { useEffect, useMemo, useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";

import { useMessages } from "../../../i18n/messages.ts";
import type { DetailRoutes } from "../../../routes.ts";
import { formatQueryError } from "../../../state/forge.ts";
import { appAtomRegistry } from "../../../state/registry.ts";
import { vcsEnvironment } from "../../../state/vcs.ts";
import { Button } from "../../../ui/Button.tsx";
import { GroupedSection } from "../../../ui/Grouped.tsx";
import { NavigationBar } from "../../../ui/NavigationBar.tsx";
import { ScrollPage } from "../../../ui/ScrollPage.tsx";
import { useTheme } from "../../../ui/theme.ts";
import { dismissKeyboard } from "../../../ui/uikit.ts";
import { ChoiceRow, FieldRow } from "../../settings/controls.tsx";
import {
  checkoutThreadBranch,
  createThreadBranch,
  createThreadWorktree,
  returnToThread,
  useThreadGit,
} from "./threadGit.ts";

const PAGE_SIZE = 100;
const NO_PAGES = Atom.make<ReadonlyArray<AsyncResult.AsyncResult<VcsListRefsResult, unknown>>>([]);

/** apps/mobile's GitBranchesSheet: a new branch, a new worktree, or an existing local branch. */
export function GitBranchesScreen() {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const params = useRoute().params as DetailRoutes["GitBranches"];
  const [threadRef] = useState(() => ({
    environmentId: params.environmentId,
    threadId: params.threadId,
  }));
  const git = useThreadGit(threadRef);
  const { target } = git;
  const cwd = target?.cwd ?? null;
  const busy = git.operationLabel !== null;
  const allowed = git.canChangeBranch && !busy && target !== null;

  // Like apps/mobile's picker, a quick local status read so checkouts see current worktrees.
  useEffect(() => {
    if (cwd === null) return;
    void runAtomCommand(
      appAtomRegistry,
      vcsEnvironment.refreshLocalStatusForPicker,
      { environmentId: threadRef.environmentId, input: { cwd } },
      { reportFailure: false },
    );
  }, [cwd, threadRef.environmentId]);

  const key = cwd === null ? null : `${threadRef.environmentId}\0${cwd}`;
  const [pagination, setPagination] = useState({ key, cursors: INITIAL_BRANCH_REF_CURSORS });
  const cursors = pagination.key === key ? pagination.cursors : INITIAL_BRANCH_REF_CURSORS;
  const pagesAtom = useMemo(
    () =>
      cwd === null
        ? NO_PAGES
        : Atom.make((get) =>
            cursors.map((cursor) =>
              get(
                vcsEnvironment.listRefs({
                  environmentId: threadRef.environmentId,
                  input: {
                    cwd,
                    refKind: "local",
                    limit: PAGE_SIZE,
                    ...(cursor === undefined ? {} : { cursor }),
                  },
                }),
              ),
            ),
          ),
    [cursors, cwd, threadRef.environmentId],
  );
  const summary = summarizeBranchRefPages(useAtomValue(pagesAtom), cursors);
  const branches = summary.branches.filter((branch) => !branch.isRemote);
  const loading = summary.loading;
  const error = summary.errorCause === null ? null : formatQueryError(summary.errorCause, m);
  const { failedCursorIndex } = summary;
  const retry =
    cwd === null || failedCursorIndex === null
      ? null
      : () => {
          const cursor = cursors[failedCursorIndex];
          appAtomRegistry.refresh(
            vcsEnvironment.listRefs({
              environmentId: threadRef.environmentId,
              input: {
                cwd,
                refKind: "local",
                limit: PAGE_SIZE,
                ...(cursor === undefined ? {} : { cursor }),
              },
            }),
          );
        };

  const currentBranch = resolveCheckoutBranch(
    git.status,
    branches.find((branch) => branch.current)?.name ?? target?.branch ?? null,
  );
  const [newBranch, setNewBranch] = useState("");
  const [baseOverride, setBaseOverride] = useState<string | null>(null);
  const defaultBaseBranch = currentBranch ?? target?.branch ?? "main";
  const worktreeBaseBranch = baseOverride ?? defaultBaseBranch;
  const baseBranch = trimAsciiWhitespace(worktreeBaseBranch);
  const [worktreeBranch, setWorktreeBranch] = useState("");

  const finish = (result: unknown) => {
    if (result !== null && navigation.isFocused()) returnToThread(navigation, threadRef);
  };

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar title={{ text: m(msg("Branches & worktrees")) }} />
      <ScrollPage lazy gap={24} paddingTop={16} paddingBottom={24} paddingHorizontal={16}>
        <View key="branch" layout={{ gap: 12 }}>
          <GroupedSection title={m(msg("New branch"))}>
            <FieldRow
              verbatim
              placeholder="feature/mobile-polish"
              defaultValue=""
              onChange={setNewBranch}
            />
          </GroupedSection>
          <Button
            label={m(msg("Create & checkout"))}
            icon="plus"
            tone="primary"
            fullWidth
            disabled={!allowed || newBranch.trim().length === 0}
            onPress={() => {
              const branch = sanitizeNewRefName(newBranch);
              if (branch.length === 0 || target === null) return;
              dismissKeyboard();
              void createThreadBranch(target, branch).then(finish);
            }}
          />
        </View>
        <View key="worktree" layout={{ gap: 12 }}>
          <GroupedSection title={m(msg("New worktree"))}>
            <FieldRow
              key={defaultBaseBranch}
              placeholder="main"
              defaultValue={worktreeBaseBranch}
              onChange={setBaseOverride}
            />
            <FieldRow
              verbatim
              placeholder="feature/mobile-thread"
              defaultValue=""
              onChange={setWorktreeBranch}
            />
          </GroupedSection>
          <Button
            label={m(msg("Create worktree"))}
            icon="square.split.2x1"
            tone="primary"
            fullWidth
            disabled={!allowed || baseBranch.length === 0 || worktreeBranch.trim().length === 0}
            onPress={() => {
              const newBranch = worktreeBranch.trim();
              if (target === null || baseBranch.length === 0 || newBranch.length === 0) return;
              dismissKeyboard();
              void createThreadWorktree(target, {
                baseBranch,
                newBranch,
              }).then(finish);
            }}
          />
        </View>
        <GroupedSection
          key="existing"
          title={m(msg("Existing branches"))}
          problem={error === null ? undefined : m(msg("Couldn't load branches"))}
          {...(loading
            ? { footer: m(msg("Loading branches...")) }
            : error !== null
              ? { footer: error }
              : branches.length === 0
                ? { footer: m(msg("No local branches found.")) }
                : {})}
        >
          {branches.map((branch) => {
            const elsewhere =
              !branch.current && branch.worktreePath !== null && branch.worktreePath !== cwd;
            return (
              <ChoiceRow
                key={branch.name}
                title={branch.name}
                description={
                  branch.worktreePath
                    ? elsewhere
                      ? m(msg("Checked out in another worktree"))
                      : m(msg("Checked out in this thread"))
                    : branch.isDefault
                      ? m(msg("Default branch"))
                      : m(msg("Local branch"))
                }
                selected={branch.current}
                disabled={!allowed || elsewhere}
                onPress={() => {
                  if (target === null) return;
                  void checkoutThreadBranch(target, branch.name).then(finish);
                }}
              />
            );
          })}
        </GroupedSection>
        {retry !== null ? (
          <Button
            key="retry"
            label={m(msg("Retry"))}
            icon="arrow.clockwise"
            fullWidth
            onPress={retry}
          />
        ) : summary.nextCursor !== null || summary.loadingMore ? (
          <Button
            key="more"
            label={m(msg("Load more"))}
            icon="arrow.down.circle"
            fullWidth
            disabled={summary.loadingMore}
            onPress={() =>
              setPagination((cur) => nextBranchRefCursors(cur, key, summary.nextCursor))
            }
          />
        ) : null}
      </ScrollPage>
    </View>
  );
}
