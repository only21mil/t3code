import { MessageId, type EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { useAtomValue } from "@effect/atom-react";
import { type Dispatch, type SetStateAction, useEffect } from "react";
import { selectHandoffImageResources } from "../../session-logic";
import type { useQuietThreadVisibleTurnItems } from "../../state/entities";
import { useAssetUrls } from "../../assets/assetUrls";
import {
  dropOptimisticHandoff,
  loadedHandoffMessageIdsAtom,
  type OptimisticBlobPreviews,
  type OptimisticUserMessages,
} from "./optimisticUserMessages";
import { replaceExpandedImagePreviewSources } from "./ExpandedImageDialog";

interface AttachmentPreviewHandoffInput {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly serverVisibleTurnItems: ReturnType<typeof useQuietThreadVisibleTurnItems>;
  /** Blob preview slots of acknowledged messages, by message id; they stand in for the server's copy. */
  readonly handoff: OptimisticUserMessages["handoff"];
  readonly blobPreviews: OptimisticBlobPreviews;
  readonly setOptimisticUserMessages: Dispatch<SetStateAction<OptimisticUserMessages>>;
}

/**
 * A sent image keeps showing its local blob preview until the server's copy has loaded, so the
 * timeline does not flash an empty frame. The handoff ends, and its blobs are revoked, once the
 * server previews load. An open viewer is moved to those server URLs before release.
 */
export function useAttachmentPreviewHandoff(input: AttachmentPreviewHandoffInput) {
  const {
    environmentId,
    threadId,
    serverVisibleTurnItems,
    blobPreviews,
    setOptimisticUserMessages,
  } = input;
  const handoffByMessageId = input.handoff;

  // Blob URLs are a browser resource owned per thread; leaving the thread or the view ends them.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- revokes the thread's blob preview URLs when the thread changes or the view unmounts
  useEffect(() => () => blobPreviews.revokeThread(threadId), [blobPreviews, threadId]);

  const serverAttachmentResources = selectHandoffImageResources(
    Object.keys(handoffByMessageId).length === 0
      ? undefined
      : serverVisibleTurnItems.flatMap(({ item }) =>
          item.type === "user_message"
            ? [{ id: item.messageId, role: "user" as const, attachments: item.attachments }]
            : [],
        ),
    handoffByMessageId,
  );
  const serverAttachmentUrls = useAssetUrls(environmentId, serverAttachmentResources);
  const serverAttachmentUrlById = new Map(
    serverAttachmentResources.flatMap((resource, index) => {
      const url = serverAttachmentUrls[index];
      return url ? [[resource.attachmentId, url] as const] : [];
    }),
  );

  // Each handoff whose paired server previews are all minted, as [messageId, serverUrls, blobUrls].
  const pendingPreloads: Array<readonly [MessageId, ReadonlyArray<string>, ReadonlyArray<string>]> =
    [];
  for (const row of serverVisibleTurnItems) {
    if (row.item.type !== "user_message") continue;
    const handoffUrls = handoffByMessageId[row.item.messageId];
    if (handoffUrls === undefined || row.item.attachments.length === 0) continue;
    const pairs = row.item.attachments
      .filter((attachment) => attachment.type === "image")
      .flatMap((attachment, imageIndex) => {
        const blobUrl = handoffUrls[imageIndex];
        return blobUrl ? [[serverAttachmentUrlById.get(attachment.id), blobUrl] as const] : [];
      });
    const serverPreviewUrls = pairs.flatMap(([serverUrl]) =>
      serverUrl === undefined || serverUrl.startsWith("blob:") ? [] : [serverUrl],
    );
    if (serverPreviewUrls.length === 0 || serverPreviewUrls.length !== pairs.length) continue;
    pendingPreloads.push([row.item.messageId, serverPreviewUrls, pairs.map(([, url]) => url)]);
  }
  const pendingPreloadsKey = JSON.stringify(pendingPreloads);
  const loadedHandoffMessageIds = useAtomValue(loadedHandoffMessageIdsAtom(pendingPreloadsKey));
  const loadedHandoffMessageIdsKey = JSON.stringify(loadedHandoffMessageIds);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- moves the open viewer, releases external blob resources, and drops the completed handoff together after server previews load
  useEffect(() => {
    const loadedIds = new Set(JSON.parse(loadedHandoffMessageIdsKey) as ReadonlyArray<MessageId>);
    if (loadedIds.size === 0) return;
    const preloads = JSON.parse(pendingPreloadsKey) as Array<
      [MessageId, ReadonlyArray<string>, ReadonlyArray<string>]
    >;
    const loadedBlobUrls = preloads.flatMap(([messageId, serverUrls, handoffUrls]) =>
      loadedIds.has(messageId)
        ? handoffUrls.flatMap((blobUrl, index) => {
            const serverUrl = serverUrls[index];
            return serverUrl ? [{ blobUrl, serverUrl }] : [];
          })
        : [],
    );
    replaceExpandedImagePreviewSources(
      new Map(loadedBlobUrls.map(({ blobUrl, serverUrl }) => [blobUrl, serverUrl])),
    );
    blobPreviews.revoke(
      threadId,
      loadedBlobUrls.map(({ blobUrl }) => blobUrl),
    );
    setOptimisticUserMessages((state) =>
      [...loadedIds].reduce(
        (next, messageId) => dropOptimisticHandoff(next, threadId, messageId),
        state,
      ),
    );
  }, [
    blobPreviews,
    loadedHandoffMessageIdsKey,
    pendingPreloadsKey,
    setOptimisticUserMessages,
    threadId,
  ]);

  const timelineAttachmentUrlById = (() => {
    const urls = new Map(serverAttachmentUrlById);
    for (const row of serverVisibleTurnItems) {
      if (row.item.type !== "user_message") continue;
      const handoffUrls = handoffByMessageId[row.item.messageId];
      if (handoffUrls === undefined) continue;
      let imageIndex = 0;
      for (const attachment of row.item.attachments) {
        if (attachment.type !== "image") continue;
        const handoffUrl = handoffUrls[imageIndex];
        imageIndex += 1;
        if (handoffUrl) urls.set(attachment.id, handoffUrl);
      }
    }
    return urls;
  })();
  return { timelineAttachmentUrlById };
}
