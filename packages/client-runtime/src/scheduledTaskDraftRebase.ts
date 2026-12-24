import type { WebhookDedupeDraft, WebhookFilterDraft } from "./scheduledTaskWebhook.ts";

/** Fields that belong together. The groups move as one while `by` differs on any side. */
export type LinkedDraftFields<T> = {
  readonly by: keyof T;
  readonly groups: ReadonlyArray<ReadonlyArray<keyof T>>;
};

type WebhookDraft = WebhookDedupeDraft & {
  readonly maxDeliveryAgeMinutes: string;
  readonly filters: ReadonlyArray<WebhookFilterDraft>;
  readonly savedFilters: ReadonlyArray<WebhookFilterDraft>;
};

export const WEBHOOK_DRAFT_GROUPS: ReadonlyArray<ReadonlyArray<keyof WebhookDraft>> = [
  ["maxDeliveryAgeMinutes"],
  ["replayKey", "savedReplayKey"],
  ["coalesceKey", "savedCoalesceKey"],
  ["coalesceWindowSeconds", "savedCoalesceWindowSeconds"],
  ["filters", "savedFilters"],
];

/** Web keeps weekdays in a Set, and filter rows get a new `id` each time they are read. */
const comparable = (value: unknown) =>
  JSON.stringify(value, (_key, entry: unknown) => {
    if (entry instanceof Set) return [...entry].sort();
    return typeof entry === "object" && entry !== null && "op" in entry
      ? { ...entry, id: undefined }
      : entry;
  });
const same = (left: unknown, right: unknown) =>
  left === right || comparable(left) === comparable(right);

/**
 * Takes a newer saved task into an open form: what the user changed stays, the rest follows.
 * `base` holds, per field, the last saved value the form showed untouched. It stays behind once
 * the user changes the field, so a saved value that happens to match theirs does not release it.
 */
export function rebaseDraft<T extends object>(
  linked: ReadonlyArray<LinkedDraftFields<T>>,
  base: T,
  draft: T,
  saved: T,
): { readonly base: T; readonly draft: T } {
  const next = { base: { ...base }, draft: { ...draft } };
  const follow = (keys: ReadonlyArray<keyof T>, whole: boolean) => {
    const changedHere = keys.some((key) => !same(base[key], draft[key]));
    if (!changedHere && keys.every((key) => same(base[key], saved[key]))) return;
    for (const key of keys) {
      if (!changedHere) next.base[key] = next.draft[key] = saved[key];
      // A kept field's `saved*` twin still follows: it decides what the save sends.
      else if (!whole && String(key).startsWith("saved")) next.draft[key] = saved[key];
    }
  };
  for (const { by, groups } of linked) {
    const whole = !same(base[by], draft[by]) || !same(base[by], saved[by]);
    for (const keys of whole ? [groups.flat()] : groups) follow(keys, whole);
  }
  const grouped = new Set(linked.flatMap(({ groups }) => groups.flat()));
  for (const key of Object.keys(saved) as Array<keyof T>) {
    if (!grouped.has(key)) follow([key], false);
  }
  return next;
}

type MobileScheduleDraft = WebhookDraft &
  Record<"mode" | "timeOfDay" | "weekdays" | "runAt" | "intervalMinutes" | "signature", unknown>;

/** The form fields apps/mobile and apps/mobile-nitro share. */
type MobileDraft = Record<
  | "projectId"
  | "threadId"
  | "threadMode"
  | "workspace"
  | "baseRef"
  | "checkoutPath"
  | "startFromOrigin",
  unknown
> & { readonly schedule: MobileScheduleDraft };

const MOBILE_DRAFT_FIELDS: ReadonlyArray<LinkedDraftFields<MobileDraft>> = [
  {
    by: "projectId",
    groups: [
      ["projectId", "threadId", "threadMode"],
      ["workspace", "baseRef", "checkoutPath", "startFromOrigin"],
    ],
  },
];

const MOBILE_SCHEDULE_FIELDS: ReadonlyArray<LinkedDraftFields<MobileScheduleDraft>> = [
  {
    by: "mode",
    groups: [
      ["mode"],
      ["timeOfDay", "weekdays"],
      ["runAt"],
      ["intervalMinutes"],
      ["signature"],
      ...WEBHOOK_DRAFT_GROUPS,
    ],
  },
];

export function rebaseMobileDraft<T extends MobileDraft>(base: T, draft: T, saved: T) {
  const fields = rebaseDraft<T>(MOBILE_DRAFT_FIELDS, base, draft, saved);
  const schedule = rebaseDraft<T["schedule"]>(
    MOBILE_SCHEDULE_FIELDS,
    base.schedule,
    draft.schedule,
    saved.schedule,
  );
  return {
    base: { ...fields.base, schedule: schedule.base },
    draft: { ...fields.draft, schedule: schedule.draft },
  };
}
