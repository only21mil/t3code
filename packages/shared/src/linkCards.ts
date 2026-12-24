import type { TurnItemId } from "@t3tools/contracts/baseSchemas";
import {
  idleCompactionOf,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";

type StreamedTurnItem = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "assistant_message" | "reasoning" }
>;

/** Clients hold streamed items without the fields that move while they stream. */
type Projection = Pick<OrchestrationV2ThreadProjection, "messages" | "runs"> & {
  readonly turnItems: ReadonlyArray<
    | Exclude<OrchestrationV2TurnItem, StreamedTurnItem>
    | Pick<StreamedTurnItem, "id" | "type" | "status" | "runId">
  >;
};

const NO_CARDS: ReadonlySet<TurnItemId> = new Set();

/** The user wrote it in this thread; no schedule, agent or idle compaction sent it. */
export const isUserAuthoredMessage = (message: Projection["messages"][number]) =>
  message.role === "user" &&
  message.createdBy === "user" &&
  message.scheduledTaskId === undefined &&
  idleCompactionOf(message) === undefined;

/** A run the shell leaves out: T3 Code's own idle compaction, unless it failed. */
const isSilentRun = (run: Projection["runs"][number], { messages, turnItems }: Projection) =>
  messages.some(
    (message) => message.id === run.userMessageId && idleCompactionOf(message) !== undefined,
  ) &&
  !turnItems.some(
    (item) => item.runId === run.id && item.type === "compaction" && item.status === "failed",
  );

export const linkCardStillAsks = (
  item: Pick<OrchestrationV2TurnItem, "startedAt" | "updatedAt">,
  movedOnAt: DateTime.Utc | null,
) => movedOnAt === null || !DateTime.isGreaterThan(movedOnAt, item.startedAt ?? item.updatedAt);

/**
 * The link cards that wait on the user. A link card's agent asked without waiting, so the card
 * outlives its run, until the user writes in the thread again or a later run completes, either
 * of which moves past it. The shell and the timelines share this, so a card stays in view
 * exactly while the thread list says it needs input. The shell SQL checks the same rule.
 */
export function waitingLinkCardIds(projection: Projection): ReadonlySet<TurnItemId> {
  const waiting = projection.turnItems.flatMap((item) =>
    item.type === "link_request" && item.status === "waiting" ? [item] : [],
  );
  if (waiting.length === 0) return NO_CARDS;
  const movedOn = [
    ...projection.messages.filter(isUserAuthoredMessage).map((message) => message.updatedAt),
    ...projection.runs
      .filter((run) => run.status === "completed" && !isSilentRun(run, projection))
      .map((run) => run.requestedAt),
  ];
  return new Set(
    waiting
      .filter((item) => movedOn.every((at) => linkCardStillAsks(item, at)))
      .map((item) => item.id),
  );
}
