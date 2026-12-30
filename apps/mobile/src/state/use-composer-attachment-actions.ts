import * as Dialog from "../components/ui/Dialog";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { useMessages, msg } from "gt-react-native";
import { useRef } from "react";

import {
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
} from "@t3tools/contracts/chatAttachment";
import type { ServerConfig } from "@t3tools/contracts/server";
import {
  clampFileAttachmentUploadBytes,
  fileAttachmentTooLargeMessage,
  validateAttachmentForTarget,
} from "@t3tools/client-runtime/state/attachments";
import { nextPastedTextFileName } from "@t3tools/client-runtime/text-paste";
import { imageMimeType, isHeicImage } from "@t3tools/shared/image";
import type { ComposerTextPaste } from "../components/ComposerEditor";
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
import {
  appendComposerDraftAttachments,
  captureComposerDraftInsertion,
  countComposerDraftAttachmentsAfterSelection,
  getComposerDraftAfterSelection,
  getComposerDraftSnapshot,
  type ComposerDraftInsertion,
} from "./use-composer-drafts";
import { startComposerDraftOperation } from "./composerDraftOperations";
import { getComposerDraftServerConfig } from "./composer-attachment-uploads";
import { getQueuedRunEdit, keptQueuedEditAttachments } from "./queued-run-edit";
import { loadResizeImageAttachments } from "./preferences";
import type { AttachPreviewFile } from "../lib/mediaActionsSource";

type ComposerDraftOperationHandle = ReturnType<typeof startComposerDraftOperation>;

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
  const targetServerConfig = (target: string, moved: boolean) => {
    const live = getComposerDraftServerConfig(target);
    return live !== null || moved ? live : props.serverConfig;
  };
  const append = async (
    key: string,
    operation: ComposerDraftOperationHandle,
    attachments: ReadonlyArray<DraftComposerAttachment>,
    insertion: ComposerDraftInsertion,
  ): Promise<{ readonly rejected: number; readonly problems: ReadonlyArray<string> }> => {
    if (operation.signal.aborted) {
      await Promise.all(
        attachments.flatMap((item) =>
          item.fileUri ? [removePersistedComposerAttachmentFile(item.fileUri)] : [],
        ),
      );
      return { rejected: 0, problems: [] };
    }
    if (attachments.length === 0) {
      return { rejected: 0, problems: [] };
    }
    const target = operation.draftKey();
    const moved = target !== key;
    const targetCapabilities = targetServerConfig(target, moved)?.environment.capabilities;
    const valid: DraftComposerAttachment[] = [];
    const invalid: DraftComposerAttachment[] = [];
    const problems: string[] = [];
    for (const attachment of attachments) {
      const kind =
        attachment.type === "image"
          ? "image"
          : attachment.mimeType.toLowerCase().startsWith("video/")
            ? "video"
            : "file";
      const failure = validateAttachmentForTarget(
        { kind, sizeBytes: attachment.sizeBytes },
        targetCapabilities,
      );
      if (failure === null) {
        valid.push(attachment);
        continue;
      }
      invalid.push(attachment);
      const message =
        failure.reason === "empty"
          ? m(msg`'${{ name: attachment.name }}' is empty or could not be read.`)
          : failure.reason === "unsupported-video"
            ? m(msg("Video attachments are unavailable here."))
            : failure.reason === "unsupported-file"
              ? m(msg("This server does not support file attachments."))
              : fileAttachmentTooLargeMessage(attachment.name, failure.maxBytes, m);
      if (!problems.includes(message)) problems.push(message);
    }
    if (invalid.length > 0) {
      await Promise.all(
        invalid.flatMap((item) =>
          item.fileUri ? [removePersistedComposerAttachmentFile(item.fileUri)] : [],
        ),
      );
    }
    if (valid.length === 0) {
      return { rejected: 0, problems };
    }
    const edit = moved ? null : readEdit();
    const { text } = getComposerDraftSnapshot(target);
    const rejected = appendComposerDraftAttachments(target, valid, {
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
  };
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
    errors: ReadonlyArray<string | null | undefined>,
    rejected: number,
  ) => {
    const problems: string[] = [];
    for (const error of errors) {
      if (error && !problems.includes(error)) problems.push(error);
    }
    if (rejected) {
      const limitMessage = m(
        msg`You can attach up to ${{ max: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }} attachments per message.`,
      );
      if (!problems.includes(limitMessage)) problems.push(limitMessage);
    }
    if (problems.length) Dialog.alert(title, problems.join("\n\n"));
  };
  const onPickDraftMedia = async (source: ComposerMediaSource) => {
    const key = props.draftKey;
    if (!key || props.locked) return;
    const insertion = captureComposerDraftInsertion(key);
    await withDraftOperation(key, async (operation) => {
      const sourceVideoBytes = capabilities?.fileAttachments?.maxUploadBytes;
      const result = await pickComposerMedia({
        acceptSelection: importOnSelection(operation),
        existingCount: countAfterSelection(key, insertion),
        source,
        maxVideoBytes:
          source === "library" && sourceVideoBytes !== undefined
            ? PROVIDER_SEND_TURN_MAX_FILE_BYTES
            : sourceVideoBytes,
        resizeImages: await loadResizeImageAttachments(),
      });
      const appended = await append(key, operation, result.attachments, insertion);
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
        maxBytes: PROVIDER_SEND_TURN_MAX_FILE_BYTES,
        resizeImages: await loadResizeImageAttachments(),
      });
      const appended = await append(key, operation, result.files, insertion);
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
    const maxFileBytes = capabilities?.fileAttachments?.maxUploadBytes;
    const pasteFileMaxBytes =
      maxFileBytes === undefined ? undefined : PROVIDER_SEND_TURN_MAX_FILE_BYTES;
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
          maxBytes: pasteFileMaxBytes,
        });
        const attachments = [...images.attachments, ...files.attachments];
        const appended = await append(key, operation, attachments, insertion);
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
        const currentTarget = operation.draftKey();
        const currentMaxBytes = targetServerConfig(currentTarget, currentTarget !== key)
          ?.environment.capabilities.fileAttachments?.maxUploadBytes;
        // Videos, PDFs and other files take the file picker's path.
        if (currentMaxBytes === undefined) {
          file.dispose();
          throw new Error(m(msg("This server does not support file attachments.")));
        }
        const attachment = await createComposerFileAttachment({
          uri: file.uri,
          name: file.name,
          mimeType: file.mimeType || "application/octet-stream",
          sizeBytes: null,
          maxBytes: PROVIDER_SEND_TURN_MAX_FILE_BYTES,
        }).finally(file.dispose);
        const appended = await append(key, operation, [attachment], insertion);
        if (appended.rejected) await removePersistedComposerAttachmentFile(attachment.fileUri);
        if (!signal.aborted)
          report(m(msg("Could not attach file")), appended.problems, appended.rejected);
        return;
      }
      const result = await convertPastedImagesToAttachments({
        uris: [file.uri],
        previewNames: [file.name],
        resizeImages: await loadResizeImageAttachments(),
      }).finally(file.dispose);
      const appended = await append(key, operation, result.attachments, insertion);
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
        const appended = await append(key, operation, [attachment], {
          text: paste.value,
          ...paste.selection,
        });
        if (appended.rejected) await removePersistedComposerAttachmentFile(attachment.fileUri);
        report(m(msg("Could not attach pasted text")), appended.problems, appended.rejected);
        if (signal.aborted) return false;
        if (appended.rejected > 0) return false;
        return appended.problems.length === 0;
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
