import * as Dialog from "../components/ui/Dialog";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { useMessages, msg, mSource, type M } from "gt-react-native";
import { useRef } from "react";

import {
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
} from "@t3tools/contracts/chatAttachment";
import type { ServerConfig } from "@t3tools/contracts/server";
import {
  clampFileAttachmentUploadBytes,
  fileAttachmentTooLargeMessage,
  validateAttachmentForEnvironment,
} from "@t3tools/client-runtime/state/attachments";
import { nextPastedTextFileName } from "@t3tools/client-runtime/text-paste";
import { imageMimeType, isHeicImage } from "@t3tools/shared/image";
import { videoMimeType } from "@t3tools/shared/video";
import type { ComposerTextPaste } from "../components/ComposerEditor";
import { environmentCatalog } from "../connection/catalog";
import { composerDraftEnvironmentId } from "../lib/composerAttachmentUploadQueue";
import {
  convertPastedFilesToAttachments,
  convertPastedImagesToAttachments,
  createComposerFileAttachment,
  createPastedTextComposerAttachment,
  isPastedFileUri,
  pickComposerFiles,
  pickComposerMedia,
  type ComposerMediaSource,
  removePersistedComposerAttachmentFile,
  type DraftComposerAttachment,
} from "../lib/composerImages";
import { appAtomRegistry } from "./atom-registry";
import {
  appendComposerDraftAttachments,
  captureComposerDraftInsertion,
  countComposerDraftAttachmentsAfterSelection,
  getComposerDraftAfterSelection,
  getComposerDraftSnapshot,
  type ComposerDraftInsertion,
} from "./use-composer-drafts";
import { startComposerDraftOperation } from "./composerDraftOperations";
import { getQueuedRunEdit, keptQueuedEditAttachments } from "./queued-run-edit";
import { loadResizeImageAttachments } from "./preferences";
import { serverEnvironment } from "./server";
import { threadOutboxManager } from "./thread-outbox";
import type { AttachPreviewFile } from "../lib/mediaActionsSource";

type ComposerDraftOperationHandle = ReturnType<typeof startComposerDraftOperation>;

function readTargetServerConfig(
  targetKey: string,
  fallback: ServerConfig | null | undefined,
  moved: boolean,
): ServerConfig | null | undefined {
  const knownEnvironmentIds = appAtomRegistry
    .get(environmentCatalog.catalogValueAtom)
    .entries.keys();
  const queued = Object.values(
    appAtomRegistry.get(threadOutboxManager.queuedMessagesByThreadKeyAtom),
  ).flat();
  const draft = getComposerDraftSnapshot(targetKey);
  const environmentId = composerDraftEnvironmentId(targetKey, knownEnvironmentIds, queued, draft);
  if (environmentId === null) return moved ? null : fallback;
  return appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId));
}

export async function appendImportedDraftAttachments(input: {
  readonly key: string;
  readonly operation: ComposerDraftOperationHandle;
  readonly attachments: ReadonlyArray<DraftComposerAttachment>;
  readonly insertion: ComposerDraftInsertion;
  readonly source: "media" | "files";
  readonly fallbackServerConfig: ServerConfig | null | undefined;
  readonly readEdit?: () => ReturnType<typeof getQueuedRunEdit>;
  readonly resolve?: M;
}): Promise<{ readonly rejected: number; readonly problems: ReadonlyArray<string> }> {
  const { key, operation, attachments, insertion, source } = input;
  const resolve = input.resolve ?? mSource;
  if (operation.signal.aborted) {
    await Promise.all(
      attachments.flatMap((item) =>
        item.fileUri ? [removePersistedComposerAttachmentFile(item.fileUri)] : [],
      ),
    );
    return { rejected: 0, problems: [] };
  }
  const target = operation.draftKey();
  const moved = target !== key;
  const targetConfig = readTargetServerConfig(target, input.fallbackServerConfig, moved);
  const accepted: DraftComposerAttachment[] = [];
  const rejectedFiles: DraftComposerAttachment[] = [];
  const problems: string[] = [];
  for (const attachment of attachments) {
    const kind =
      attachment.type === "image" ? "image" : videoMimeType(attachment) !== null ? "video" : "file";
    const rejection = validateAttachmentForEnvironment(
      { kind, sizeBytes: attachment.sizeBytes },
      targetConfig,
    );
    if (rejection === null) {
      accepted.push(attachment);
      continue;
    }
    rejectedFiles.push(attachment);
    const problem =
      rejection._tag === "TooLarge"
        ? fileAttachmentTooLargeMessage(attachment.name, rejection.maxBytes, resolve)
        : rejection._tag === "UnsupportedVideo" && source === "media"
          ? resolve(msg("Video attachments are unavailable here."))
          : resolve(msg("This server does not support file attachments."));
    if (!problems.includes(problem)) problems.push(problem);
  }
  if (rejectedFiles.length > 0) {
    await Promise.all(
      rejectedFiles.flatMap((item) =>
        item.fileUri ? [removePersistedComposerAttachmentFile(item.fileUri)] : [],
      ),
    );
  }
  if (accepted.length === 0) return { rejected: 0, problems };
  const edit = moved ? null : (input.readEdit?.() ?? null);
  const { text } = getComposerDraftSnapshot(target);
  const rejected = appendComposerDraftAttachments(target, accepted, {
    appendReference: true,
    skipImageReferencesWithoutText: true,
    addition: operation.addition,
    // The selection was in the draft this left, so chips go after the new draft's text.
    insertion: moved ? { text, start: text.length, end: text.length } : insertion,
    maxAttachments:
      edit === null
        ? PROVIDER_SEND_TURN_MAX_ATTACHMENTS
        : (retained) =>
            PROVIDER_SEND_TURN_MAX_ATTACHMENTS -
            keptQueuedEditAttachments(edit, retained.context).length,
  });
  return { rejected, problems };
}

export function useComposerAttachmentActions(props: {
  readonly draftKey: string | null;
  readonly serverConfig: ServerConfig | null | undefined;
  readonly locked?: boolean;
  /** A queued message being edited keeps its attachments outside the draft. */
  readonly queuedEditThreadKey?: string | null;
}) {
  const m = useMessages();
  const reservedNames = useRef(new Map<string, Set<string>>());
  const capabilities = props.serverConfig?.environment.capabilities;
  const readEdit = () =>
    props.queuedEditThreadKey ? getQueuedRunEdit(props.queuedEditThreadKey) : null;
  const countAfterSelection = (key: string, insertion: ComposerDraftInsertion) => {
    const edit = readEdit();
    if (edit === null) return countComposerDraftAttachmentsAfterSelection(key, insertion);
    const retained = getComposerDraftAfterSelection(key, insertion);
    return retained.attachments.length + keptQueuedEditAttachments(edit, retained.context).length;
  };
  const readTargetFileLimit = (
    key: string,
    operation: ComposerDraftOperationHandle,
    fallbackWhenUnknown: number | undefined,
  ): number | undefined => {
    const target = operation.draftKey();
    const config = readTargetServerConfig(target, props.serverConfig, target !== key);
    if (config == null) return fallbackWhenUnknown;
    return config.environment.capabilities.fileAttachments?.maxUploadBytes;
  };
  const append = (
    key: string,
    operation: ComposerDraftOperationHandle,
    attachments: ReadonlyArray<DraftComposerAttachment>,
    insertion: ComposerDraftInsertion,
    source: "media" | "files",
  ) =>
    appendImportedDraftAttachments({
      key,
      operation,
      attachments,
      insertion,
      source,
      fallbackServerConfig: props.serverConfig,
      readEdit,
      resolve: m,
    });
  // A picker may finish after its draft was discarded or the composer moved off it.
  const withDraftOperation = async <T>(
    key: string,
    work: (operation: ComposerDraftOperationHandle) => Promise<T>,
  ) => {
    const operation = startComposerDraftOperation(key);
    return work(operation).finally(operation.finish);
  };
  const importOnSelection = (operation: ComposerDraftOperationHandle) => () => {
    operation.startAttachmentImport();
    return true;
  };
  const report = (
    title: string,
    error: string | ReadonlyArray<string | null | undefined> | null | undefined,
    rejected: number,
  ) => {
    const raw = Array.isArray(error) ? error : [error];
    const problems: string[] = [];
    for (const item of raw) {
      if (item && !problems.includes(item)) problems.push(item);
    }
    if (rejected > 0) {
      const limitProblem = m(
        msg`You can attach up to ${{ max: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }} attachments per message.`,
      );
      if (!problems.includes(limitProblem)) problems.push(limitProblem);
    }
    if (problems.length) Dialog.alert(title, problems.join("\n\n"));
  };
  const onPickDraftMedia = async (source: ComposerMediaSource) => {
    const key = props.draftKey;
    if (!key || props.locked) return;
    const insertion = captureComposerDraftInsertion(key);
    await withDraftOperation(key, async (operation) => {
      const result = await pickComposerMedia({
        acceptSelection: importOnSelection(operation),
        existingCount: countAfterSelection(key, insertion),
        source,
        maxVideoBytes: capabilities?.fileAttachments?.maxUploadBytes,
        readMaxVideoBytes: () =>
          readTargetFileLimit(
            key,
            operation,
            capabilities?.fileAttachments !== undefined
              ? PROVIDER_SEND_TURN_MAX_FILE_BYTES
              : undefined,
          ),
        resizeImages: await loadResizeImageAttachments(),
      });
      const appended = await append(key, operation, result.attachments, insertion, "media");
      report(
        m(msg("Could not attach photo or video")),
        [result.error, ...appended.problems],
        appended.rejected,
      );
    });
  };
  const onPickDraftFiles = async () => {
    const key = props.draftKey;
    if (!key || props.locked) return;
    const maxBytes = capabilities?.fileAttachments?.maxUploadBytes;
    if (maxBytes === undefined) {
      Dialog.alert(
        m(msg("Could not attach file")),
        m(msg("This server does not support file attachments.")),
      );
      return;
    }
    const insertion = captureComposerDraftInsertion(key);
    await withDraftOperation(key, async (operation) => {
      const result = await pickComposerFiles({
        acceptSelection: importOnSelection(operation),
        existingCount: countAfterSelection(key, insertion),
        maxBytes,
        readMaxBytes: () => readTargetFileLimit(key, operation, PROVIDER_SEND_TURN_MAX_FILE_BYTES),
        resizeImages: await loadResizeImageAttachments(),
      });
      const appended = await append(key, operation, result.files, insertion, "files");
      report(
        m(msg("Could not attach file")),
        [result.error, ...appended.problems],
        appended.rejected,
      );
    });
  };
  const onNativePasteImages = async (uris: ReadonlyArray<string>) => {
    const key = props.draftKey;
    if (!key || props.locked || !uris.length) return false;
    const insertion = captureComposerDraftInsertion(key);
    const fileUris = uris.filter(isPastedFileUri);
    const failureTitle = fileUris.length
      ? m(msg("Could not attach file"))
      : m(msg("Could not paste images"));
    return withDraftOperation(key, async (operation) => {
      const { signal } = operation;
      operation.startAttachmentImport();
      try {
        const images = await convertPastedImagesToAttachments({
          uris: uris.filter((uri) => !isPastedFileUri(uri)),
          resizeImages: await loadResizeImageAttachments(),
        });
        const files = await convertPastedFilesToAttachments({
          uris: fileUris,
          maxBytes: readTargetFileLimit(key, operation, undefined),
        });
        const attachments = [...images.attachments, ...files.attachments];
        const appended = await append(key, operation, attachments, insertion, "files");
        const problems = [images.error, files.error, ...appended.problems].filter(
          (problem): problem is string => problem !== null,
        );
        report(failureTitle, problems, appended.rejected);
        if (signal.aborted) return false;
        if (problems.length > 0) return false;
        if (appended.rejected > 0) return false;
        return attachments.length > 0;
      } catch (error) {
        Dialog.alert(failureTitle, errorDisplayMessage(error, m) ?? m(msg("Try again.")));
        return false;
      }
    });
  };
  const onAttachPreviewFile: AttachPreviewFile = async (loadFile) => {
    const key = props.draftKey;
    if (!key || props.locked) return;
    const insertion = captureComposerDraftInsertion(key);
    await withDraftOperation(key, async (operation) => {
      const { signal } = operation;
      operation.startAttachmentImport();
      const file = await loadFile(signal);
      if (!file) return;
      if (signal.aborted) {
        file.dispose();
        return;
      }
      if (
        !file.mimeType.startsWith("image/") &&
        imageMimeType(file) === null &&
        !isHeicImage(file)
      ) {
        // Videos, PDFs and other files take the file picker's path.
        const maxBytes = readTargetFileLimit(key, operation, undefined);
        if (maxBytes === undefined) {
          file.dispose();
          throw new Error(m(msg("This server does not support file attachments.")));
        }
        const attachment = await createComposerFileAttachment({
          uri: file.uri,
          name: file.name,
          mimeType: file.mimeType || "application/octet-stream",
          sizeBytes: null,
          maxBytes: clampFileAttachmentUploadBytes(maxBytes),
        }).finally(file.dispose);
        const appended = await append(key, operation, [attachment], insertion, "files");
        if (appended.rejected > 0) await removePersistedComposerAttachmentFile(attachment.fileUri);
        if (!signal.aborted)
          report(m(msg("Could not attach file")), appended.problems, appended.rejected);
        return;
      }
      const result = await convertPastedImagesToAttachments({
        uris: [file.uri],
        previewNames: [file.name],
        resizeImages: await loadResizeImageAttachments(),
      }).finally(file.dispose);
      const appended = await append(key, operation, result.attachments, insertion, "media");
      if (!signal.aborted)
        report(
          m(msg("Could not attach photo or video")),
          [result.error, ...appended.problems],
          appended.rejected,
        );
    });
  };
  const onNativePasteText = async (paste: ComposerTextPaste) => {
    const key = props.draftKey;
    if (!key || props.locked) return false;
    const maxBytes = capabilities?.fileAttachments?.maxUploadBytes;
    if (maxBytes === undefined) return false;
    // Names still being written are reserved until the draft holds them (or drops them).
    const names = reservedNames.current.get(key) ?? new Set<string>();
    reservedNames.current.set(key, names);
    const name = nextPastedTextFileName([
      ...names,
      ...(readEdit()?.existingAttachments.map(({ name }) => name) ?? []),
      ...getComposerDraftSnapshot(key).attachments.map((attachment) => attachment.name),
    ]);
    names.add(name);
    return withDraftOperation(key, async (operation) => {
      const { signal } = operation;
      operation.startAttachmentImport();
      try {
        const attachment = await createPastedTextComposerAttachment({
          text: paste.text,
          name,
          maxBytes: clampFileAttachmentUploadBytes(maxBytes),
        });
        const appended = await append(
          key,
          operation,
          [attachment],
          {
            text: paste.value,
            ...paste.selection,
          },
          "files",
        );
        if (appended.rejected > 0) await removePersistedComposerAttachmentFile(attachment.fileUri);
        report(m(msg("Could not attach pasted text")), appended.problems, appended.rejected);
        if (signal.aborted) return false;
        if (appended.rejected > 0) return false;
        if (appended.problems.length > 0) return false;
        return true;
      } catch (error) {
        Dialog.alert(
          m(msg("Could not attach pasted text")),
          errorDisplayMessage(error, m) ?? m(msg("Try again.")),
        );
        return false;
      }
    }).finally(() => names.delete(name));
  };
  return {
    onPickDraftMedia,
    onPickDraftFiles,
    onNativePasteImages,
    onNativePasteText,
    onAttachPreviewFile,
  };
}
