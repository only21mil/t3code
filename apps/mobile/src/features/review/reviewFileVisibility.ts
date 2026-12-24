import { useCallback, useMemo } from "react";

import {
  isReviewFileViewed,
  reviewFileKeys,
  toggleReviewFileViewed,
  type ReviewViewedFiles,
} from "@t3tools/client-runtime/review-viewed-files";

import { updateReviewExpandedFileIds, updateReviewViewedFiles } from "./reviewState";
import type { ReviewRenderableFile } from "./reviewModel";

function getExpandedReviewFileKeys(
  keys: ReadonlyArray<string>,
  storedKeys: ReadonlyArray<string> | undefined,
): ReadonlyArray<string> {
  if (storedKeys === undefined) return keys;
  const stored = new Set(storedKeys);
  return keys.filter((key) => stored.has(key));
}

function toggleReviewFileId(fileIds: ReadonlyArray<string>, fileId: string): ReadonlyArray<string> {
  return fileIds.includes(fileId) ? fileIds.filter((id) => id !== fileId) : [...fileIds, fileId];
}

function removeReviewFileId(fileIds: ReadonlyArray<string>, fileId: string): ReadonlyArray<string> {
  return fileIds.includes(fileId) ? fileIds.filter((id) => id !== fileId) : fileIds;
}

// A repository filter shows part of a section; what is stored for the rest of it stays.
function withStoredOutsideView(
  inView: ReadonlyArray<string>,
  stored: ReadonlyArray<string> | undefined,
  next: ReadonlyArray<string>,
): ReadonlyArray<string> {
  if (stored === undefined) return next;
  const visible = new Set(inView);
  const outside = stored.filter((entry) => !visible.has(entry));
  return outside.length === 0 ? next : [...outside, ...next];
}

export function useReviewFileVisibility(input: {
  readonly threadKey: string | null;
  readonly sectionId: string | null;
  readonly files: ReadonlyArray<ReviewRenderableFile>;
  /** Every file of the section; `files` is part of it under a repository filter. */
  readonly sectionFiles: ReadonlyArray<ReviewRenderableFile>;
  readonly cachedExpandedFileIds: ReadonlyArray<string> | undefined;
  readonly cachedViewedFiles: ReviewViewedFiles | undefined;
}) {
  const { cachedExpandedFileIds, cachedViewedFiles, files, sectionFiles, sectionId, threadKey } =
    input;

  const expansionKeys = useMemo(() => reviewFileKeys(files), [files]);
  // Nothing stored means every file is expanded, which the first change has to write down.
  const sectionExpansionKeys = useMemo(() => reviewFileKeys(sectionFiles), [sectionFiles]);
  const expandedFileIds = useMemo(() => {
    const expandedKeys = new Set(getExpandedReviewFileKeys(expansionKeys, cachedExpandedFileIds));
    return files
      .filter((_, index) => expandedKeys.has(expansionKeys[index]!))
      .map((file) => file.id);
  }, [cachedExpandedFileIds, expansionKeys, files]);
  const viewedFileIds = useMemo(
    () =>
      files
        .filter((file, index) =>
          isReviewFileViewed(cachedViewedFiles?.get(expansionKeys[index]!), file),
        )
        .map((file) => file.id),
    [cachedViewedFiles, expansionKeys, files],
  );
  const collapsedFileIds = useMemo(() => {
    const expandedFileIdSet = new Set(expandedFileIds);
    return files.reduce<string[]>((fileIds, file) => {
      if (!expandedFileIdSet.has(file.id)) {
        fileIds.push(file.id);
      }
      return fileIds;
    }, []);
  }, [expandedFileIds, files]);

  const toggleExpandedFile = useCallback(
    (fileId: string) => {
      if (!threadKey || !sectionId) {
        return;
      }

      const key = expansionKeys[files.findIndex((file) => file.id === fileId)];
      if (key === undefined) {
        return;
      }
      updateReviewExpandedFileIds(threadKey, sectionId, (existing = sectionExpansionKeys) =>
        withStoredOutsideView(
          expansionKeys,
          existing,
          toggleReviewFileId(getExpandedReviewFileKeys(expansionKeys, existing), key),
        ),
      );
    },
    [expansionKeys, files, sectionExpansionKeys, sectionId, threadKey],
  );

  const toggleViewedFile = useCallback(
    (fileId: string) => {
      if (!threadKey || !sectionId) {
        return;
      }

      const index = files.findIndex((file) => file.id === fileId);
      const file = files[index];
      const key = expansionKeys[index];
      if (file === undefined || key === undefined) return;
      const shouldCollapse = !viewedFileIds.includes(fileId);
      updateReviewViewedFiles(threadKey, sectionId, (existing) =>
        toggleReviewFileViewed(existing, key, file),
      );

      if (shouldCollapse) {
        updateReviewExpandedFileIds(threadKey, sectionId, (existing = sectionExpansionKeys) =>
          withStoredOutsideView(
            expansionKeys,
            existing,
            removeReviewFileId(getExpandedReviewFileKeys(expansionKeys, existing), key),
          ),
        );
      }
    },
    [expansionKeys, files, sectionExpansionKeys, sectionId, threadKey, viewedFileIds],
  );

  return {
    expandedFileIds,
    viewedFileIds,
    collapsedFileIds,
    toggleExpandedFile,
    toggleViewedFile,
  };
}
