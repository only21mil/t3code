// What a run touched, for a person reading the run: the issue that started it, the pull request a
// step merged. Anything that touches something calls `noteReference`; a new kind of thing is a
// new caller, and nothing else changes.
import type { IssueRef, IssueState } from "@t3tools/contracts/issue";
import type { PullRequestRef } from "@t3tools/contracts/pullRequest";
import { WorkflowReferenceKind } from "@t3tools/contracts/workflow";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as Schema from "effect/Schema";

import type { ReferenceInput, WorkflowStore } from "./WorkflowStore.ts";

/** Keeps what the step whose code is running touches, against that step. */
export class StepReferences extends Context.Service<
  StepReferences,
  { readonly note: (reference: ReferenceInput) => Effect.Effect<void> }
>()("t3/workflows/runReferences/StepReferences") {}

/** Keep that `runId` touched `reference`, from `step` or, with none, from what started it. */
export const noteFor = (
  store: WorkflowStore["Service"],
  runId: string,
  step: string | null,
  reference: ReferenceInput,
): Effect.Effect<void> =>
  store.referenceNoted(runId, step, reference).pipe(
    // Only for a person to read: a step must never fail or wait over it.
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not keep what a workflow run touched", {
        runId,
        step,
        kind: reference.kind,
        cause: Cause.pretty(cause),
      }),
    ),
  );

/** Keep that the running step touched `reference`. Outside a step it does nothing. */
export const noteReference = (reference: ReferenceInput): Effect.Effect<void> =>
  Effect.flatMap(Effect.serviceOption(StepReferences), (current) =>
    current._tag === "None" ? Effect.void : current.value.note(reference),
  );

/** Keep what `runId` is about, among what it touched too, so it opens as they do. */
export const subjectSet = (
  store: WorkflowStore["Service"],
  runId: string,
  subject: ReferenceInput,
): Effect.Effect<void> =>
  Effect.andThen(store.runSubject(runId, subject), noteFor(store, runId, null, subject));

export const stepReferences = (
  store: WorkflowStore["Service"],
  runId: string,
  step: string,
): Context.Context<StepReferences> =>
  Context.make(StepReferences, { note: (reference) => noteFor(store, runId, step, reference) });

/** An issue, with its title and where it stands when the toucher read them. */
export const issueReference = (
  ref: IssueRef,
  seen?: { readonly title: string; readonly url: string; readonly state: IssueState },
): ReferenceInput => ({
  kind: WorkflowReferenceKind.issue,
  key: JSON.stringify([ref.tracker, ref.host ?? "", ref.scope.toLowerCase(), ref.key]),
  address: {
    projectId: ref.projectId,
    tracker: ref.tracker,
    ...(ref.host === undefined ? {} : { host: ref.host }),
    scope: ref.scope,
    key: ref.key,
  } satisfies Schema.Json,
  title: seen?.title ?? "",
  url: seen?.url,
  state: seen?.state.category,
});

/** Normalizes thread reference keys and addresses by trimming surrounding whitespace. */
export const normalizeReference = (reference: ReferenceInput): ReferenceInput => {
  if (reference.kind !== WorkflowReferenceKind.thread) return reference;
  const trimmed = reference.key.trim();
  if (trimmed === reference.key) return reference;
  const address =
    typeof reference.address === "object" &&
    reference.address !== null &&
    !Array.isArray(reference.address)
      ? { ...reference.address, threadId: trimmed }
      : { threadId: trimmed };
  return { ...reference, key: trimmed, address };
};

/** A thread that started or is attached to a workflow run. */
export const threadReference = (threadId: string): ReferenceInput => {
  const trimmed = threadId.trim();
  return {
    kind: WorkflowReferenceKind.thread,
    key: trimmed,
    address: { threadId: trimmed },
    title: "",
  };
};

/** A CLI `--subject` value: a web address when valid http(s), otherwise a thread id. */
export const startSubjectReference = (subject: string): ReferenceInput => {
  const trimmed = subject.trim();
  if (URL.canParse(trimmed) && /^https?:$/.test(new URL(trimmed).protocol)) {
    return {
      kind: WorkflowReferenceKind.url,
      key: trimmed,
      address: { url: trimmed },
      title: "",
      url: trimmed,
    };
  }
  return threadReference(trimmed);
};

/** A pull request by its normalized host and repository, so every way of naming it is one. */
export const pullRequestReference = (
  ref: Pick<PullRequestRef, "projectId" | "repository" | "number"> & { readonly host: string },
  seen?: { readonly title?: string; readonly url?: string; readonly state?: string },
): ReferenceInput => ({
  kind: WorkflowReferenceKind.pullRequest,
  key: JSON.stringify([ref.host, ref.repository, ref.number]),
  address: {
    projectId: ref.projectId,
    host: ref.host,
    repository: ref.repository,
    number: ref.number,
  },
  title: seen?.title ?? "",
  url: seen?.url,
  state: seen?.state,
});
