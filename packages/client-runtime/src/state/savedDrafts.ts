import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/** A draft this build cannot decode, kept as it was saved. A list, because keys can repeat. */
export const UnreadableSavedDraft = Schema.Struct({
  key: Schema.String,
  draft: Schema.Unknown,
});
export type UnreadableSavedDraft = typeof UnreadableSavedDraft.Type;

/**
 * Decodes saved drafts one by one, so one unreadable draft cannot hide the rest. Unreadable ones
 * are saved apart from `drafts`: their composer looks empty, and its next draft would replace them.
 * Once readable, they come after the draft that took their key, for the caller to merge.
 */
export function readSavedDrafts<Draft>(
  saved: {
    readonly drafts: Readonly<Record<string, unknown>>;
    readonly unreadableDrafts?: ReadonlyArray<UnreadableSavedDraft> | undefined;
  },
  decode: (draft: unknown) => Option.Option<Draft>,
): {
  readonly drafts: ReadonlyArray<readonly [key: string, draft: Draft]>;
  readonly unreadableDrafts: ReadonlyArray<UnreadableSavedDraft>;
} {
  const drafts: Array<readonly [string, Draft]> = [];
  const unreadableDrafts: Array<UnreadableSavedDraft> = [];
  const read = (key: string, draft: unknown) => {
    const decoded = decode(draft);
    if (Option.isSome(decoded)) drafts.push([key, decoded.value]);
    else unreadableDrafts.push({ key, draft });
  };
  for (const key of Object.keys(saved.drafts)) read(key, saved.drafts[key]);
  for (const { key, draft } of saved.unreadableDrafts ?? []) read(key, draft);
  return { drafts, unreadableDrafts };
}

/** Reports the outcome of each draft save. Warns on the first of a run of failures, not on each. */
export function createDraftSaveReporter(warn: () => void): (saved: boolean) => void {
  let failing = false;
  return (saved) => {
    if (!saved && !failing) warn();
    failing = !saved;
  };
}

/** Keeps the current draft's attachments first and adds the ones only the saved draft has. */
export function mergeSavedDraftAttachments<Attachment extends { readonly id: string }>(
  current: ReadonlyArray<Attachment>,
  saved: ReadonlyArray<Attachment>,
): ReadonlyArray<Attachment> {
  const ids = new Set(current.map((attachment) => attachment.id));
  return [...current, ...saved.filter((attachment) => !ids.has(attachment.id))];
}

export type SavedDraftField = "text" | "records" | "files" | "newChat" | "newChatPicks";

type SavedDraftAttachmentList<Attachment extends { readonly id: string }> = {
  readonly attachments: ReadonlyArray<Attachment>;
};

export type SavedDraftMergeShape<
  Files extends SavedDraftAttachmentList<Attachment>,
  NewChatPicks extends SavedDraftAttachmentList<Attachment>,
  NewChat,
  Record,
  Attachment extends { readonly id: string },
> = {
  readonly text: string;
  readonly records: ReadonlyArray<Record>;
  readonly files?: Files;
  readonly newChat?: NewChat;
  readonly newChatPicks?: NewChatPicks;
};

export function mergeSavedDraftPicks<
  Attachment extends { readonly id: string },
  Picks extends SavedDraftAttachmentList<Attachment>,
>(existing: Picks | undefined, saved: Picks | undefined): Picks | undefined {
  if (!existing || !saved) return existing ?? saved;
  return {
    ...saved,
    ...existing,
    attachments: mergeSavedDraftAttachments(existing.attachments, saved.attachments),
  };
}

/** Reconciles edits made before saved drafts finish loading with the persisted draft. */
export function mergeSavedDraft<
  Attachment extends { readonly id: string },
  Files extends SavedDraftAttachmentList<Attachment>,
  NewChatPicks extends SavedDraftAttachmentList<Attachment>,
  NewChat,
  Record,
  Draft extends SavedDraftMergeShape<Files, NewChatPicks, NewChat, Record, Attachment>,
>(saved: Draft, current: Draft, changed: ReadonlySet<SavedDraftField> | undefined): Draft {
  if (changed === undefined) return { ...saved, ...current };
  let merged: Draft = { ...saved };
  for (const field of changed) {
    if (field === "files") {
      if (current.files === undefined) {
        // An empty live list before hydration is not an instruction to discard unseen saved files.
      } else {
        Object.assign(merged, {
          files: saved.files
            ? {
                ...current.files,
                attachments: mergeSavedDraftAttachments(
                  current.files.attachments,
                  saved.files.attachments,
                ),
              }
            : current.files,
        });
      }
    } else if (field === "newChatPicks") {
      if (current.newChatPicks === undefined) {
        Reflect.deleteProperty(merged, "newChatPicks");
      } else {
        Object.assign(merged, {
          newChatPicks: mergeSavedDraftPicks(current.newChatPicks, saved.newChatPicks),
        });
      }
    } else if (field === "newChat") {
      if (current.newChat === undefined) {
        Reflect.deleteProperty(merged, "newChat");
      } else Object.assign(merged, { newChat: current.newChat });
    } else if (field === "text") {
      Object.assign(merged, { text: current.text });
    } else {
      Object.assign(merged, { records: current.records });
    }
  }
  return merged;
}
