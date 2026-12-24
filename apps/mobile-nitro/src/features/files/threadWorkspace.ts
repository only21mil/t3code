import { msg } from "gt-i18n";
import { useAtomValue } from "@effect/atom-react";
import type { AssetResource } from "@t3tools/contracts/assets";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Atom from "effect/reactivity/Atom";

import { useMessages } from "../../i18n/messages.ts";

import { newChatDraftAtom } from "../../state/newChat.ts";
import {
  environmentThreadDetails,
  environmentThreadShells,
  projectAtomOrNone,
} from "../../state/threads.ts";

const NO_REVISION_ATOM = Atom.make<string | null | undefined>(undefined);
/** Changes when a tool call of its thread may have changed the host file. */
export function useFileRevision(file: { environmentId: EnvironmentId; resource: AssetResource }) {
  return useAtomValue(
    file.resource._tag === "media-file"
      ? environmentThreadDetails.workspaceMutationIdAtom({ ...file, ...file.resource })
      : NO_REVISION_ATOM,
  );
}

/**
 * The folder a thread works in, its worktree or its project's, and the project's name. A
 * new-thread draft has no thread yet, so its project's folder stands in, as apps/mobile's
 * NewTaskFiles browses it.
 */
export function useThreadWorkspace(threadRef: ScopedThreadRef) {
  const thread = useAtomValue(environmentThreadDetails.threadOutlineAtom(threadRef));
  const shell = useAtomValue(environmentThreadShells.quietThreadShellAtom(threadRef));
  const worktreePath = useAtomValue(environmentThreadDetails.worktreePathAtom(threadRef));
  const draftProjectId = useAtomValue(newChatDraftAtom, (draft) =>
    draft?.threadId === threadRef.threadId ? draft.projectId : null,
  );
  const projectId =
    shell?.projectId ?? thread?.projection.thread.projectId ?? draftProjectId ?? null;
  const project = useAtomValue(projectAtomOrNone(threadRef.environmentId, projectId));
  const m = useMessages();
  return {
    thread,
    cwd: worktreePath ?? project?.workspaceRoot ?? null,
    projectName: project?.title ?? m(msg("Files")),
  };
}
