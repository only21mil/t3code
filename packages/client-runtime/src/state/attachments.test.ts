import { describe, expect, it } from "@effect/vitest";
import type {
  AttachmentCreateUploadUrlInput,
  AttachmentCreateUploadUrlResult,
  AttachmentDeleteInput,
} from "@t3tools/contracts/assets";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type { AtomCommand } from "./runtime.ts";
import {
  addedOrderIndex,
  beginAttachmentAddition,
  dedupeComposerAttachments,
  endAttachmentAddition,
  insertInAddedOrder,
  previewFileMimeType,
  runAttachmentUploadCycle,
} from "./attachments.ts";

const environmentId = EnvironmentId.make("environment-1");
const registry = {} as AtomRegistry.AtomRegistry;

type CreateUploadUrlCommand = AtomCommand<
  { readonly environmentId: EnvironmentId; readonly input: AttachmentCreateUploadUrlInput },
  AttachmentCreateUploadUrlResult,
  never
>;

type RemoveCommand = AtomCommand<
  { readonly environmentId: EnvironmentId; readonly input: AttachmentDeleteInput },
  unknown,
  never
>;

function makeCreateUploadUrl(attachmentId: string): CreateUploadUrlCommand {
  return {
    label: "test:create-upload-url",
    run: () =>
      Effect.succeed({
        attachmentId,
        relativeUrl: `/api/attachments/upload/${attachmentId}`,
        expiresAt: 1,
      }),
  };
}

const removeCalls: string[] = [];
const remove: RemoveCommand = {
  label: "test:remove",
  run: (_registry, input) =>
    Effect.sync(() => {
      removeCalls.push(input.input.attachmentId);
    }),
};

const uploadInput: AttachmentCreateUploadUrlInput = {
  type: "file",
  name: "report.pdf",
  mimeType: "application/pdf",
  sizeBytes: 3,
};

describe("runAttachmentUploadCycle", () => {
  it.effect("aborts the transfer and deletes the fresh mint when interrupted", () =>
    Effect.gen(function* () {
      removeCalls.length = 0;
      const transferStarted = Promise.withResolvers<void>();
      let aborted = false;
      const cycle = yield* Effect.forkChild(
        runAttachmentUploadCycle({
          registry,
          createUploadUrl: makeCreateUploadUrl("pending-cancelled"),
          remove,
          environmentId,
          upload: uploadInput,
          resolveUploadUrl: () => "https://environment.test/upload",
          transport: () =>
            Effect.callback<void>(() => {
              transferStarted.resolve();
              return Effect.sync(() => {
                aborted = true;
              });
            }),
        }),
      );
      yield* Effect.promise(() => transferStarted.promise);
      yield* Fiber.interrupt(cycle);

      expect(aborted).toBe(true);
      expect(removeCalls).toEqual(["pending-cancelled"]);
    }),
  );

  it.effect("keeps the minted id on transfer failure so the caller can retry or release", () =>
    Effect.gen(function* () {
      removeCalls.length = 0;
      const result = yield* runAttachmentUploadCycle({
        registry,
        createUploadUrl: makeCreateUploadUrl("pending-failed"),
        remove,
        environmentId,
        upload: uploadInput,
        resolveUploadUrl: () => "https://environment.test/upload",
        transport: () => Effect.fail({ _tag: "UploadRejected", status: 413 } as const),
      });

      expect(result).toMatchObject({
        status: "failed",
        step: "transfer",
        attachmentId: "pending-failed",
      });
      expect(removeCalls).toEqual([]);
    }),
  );
});

describe("previewFileMimeType", () => {
  const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

  it("reads a generic image's type from its bytes and keeps any definite type", () => {
    expect(
      previewFileMimeType({ kind: "image", reportedType: "application/octet-stream", head: png }),
    ).toBe("image/png");
    expect(previewFileMimeType({ kind: "image", reportedType: "", head: png })).toBe("image/png");
    expect(previewFileMimeType({ kind: "image", reportedType: "image/jpeg; q=1", head: png })).toBe(
      "image/jpeg",
    );
    expect(
      previewFileMimeType({ kind: "video", reportedType: "application/octet-stream", head: png }),
    ).toBe("application/octet-stream");
  });
});

describe("insertInAddedOrder", () => {
  const item = (id: string) => ({ id });
  const ids = (held: ReadonlyArray<{ readonly id: string }>) => held.map(({ id }) => id);

  it("puts a slow attachment ahead of the ones added while it was preparing", () => {
    const slow = beginAttachmentAddition();
    const slower = beginAttachmentAddition();
    const fast = beginAttachmentAddition();
    let held = insertInAddedOrder([item("before")], [item("fast")], fast);
    endAttachmentAddition(fast);
    // With no addition, like a path nobody wired up, it is appended.
    held = insertInAddedOrder(held, [item("unprepared")]);
    expect(ids(held)).toEqual(["before", "fast", "unprepared"]);
    // A preparing tile is drawn where its attachment will land.
    expect(addedOrderIndex(held, slower)).toBe(1);

    held = insertInAddedOrder(held, [item("slower-1"), item("slower-2")], slower);
    endAttachmentAddition(slower);
    held = insertInAddedOrder(held, [item("slow")], slow);
    endAttachmentAddition(slow);

    expect(ids(held)).toEqual(["before", "slow", "slower-1", "slower-2", "fast", "unprepared"]);
  });

  it("keeps a preparing attachment behind ones moved or restored into the draft meanwhile", () => {
    const slow = beginAttachmentAddition();
    // Added before `slow`, and only now back in the draft: a move or a restore has no addition.
    const held = insertInAddedOrder([], [item("earlier")]);

    expect(ids(insertInAddedOrder(held, [item("slow")], slow))).toEqual(["earlier", "slow"]);
    endAttachmentAddition(slow);
  });

  it("appends when nothing was added meanwhile, also after its addition has ended", () => {
    const first = beginAttachmentAddition();
    const second = beginAttachmentAddition();
    endAttachmentAddition(first);
    const held = insertInAddedOrder([item("held")], [item("first")], first);

    expect(ids(insertInAddedOrder(held, [item("second")], second))).toEqual([
      "held",
      "first",
      "second",
    ]);
    endAttachmentAddition(second);
  });
});

describe("dedupeComposerAttachments", () => {
  interface TestAttachment {
    readonly id: string;
    readonly name: string;
    readonly mimeType: string;
    readonly sizeBytes: number;
    readonly fileUri?: string;
    readonly contentDigest?: string;
  }

  const makeItem = (id: string, overrides: Partial<TestAttachment> = {}): TestAttachment => ({
    id,
    name: "pasted-image.png",
    mimeType: "image/png",
    sizeBytes: 5,
    fileUri: `file:///attachments/${id}.png`,
    ...overrides,
  });

  it("re-checks the live draft after async hashing so removing a matching item keeps the incoming copy", async () => {
    const existingItem = makeItem("existing");
    const incomingItem = makeItem("incoming");
    let liveDraft: ReadonlyArray<TestAttachment> = [existingItem];
    const hashStarted = Promise.withResolvers<void>();
    const releaseHash = Promise.withResolvers<void>();

    const dedupePromise = dedupeComposerAttachments(
      () => liveDraft,
      [incomingItem],
      async (item) => {
        if (item.id === "existing") {
          hashStarted.resolve();
          await releaseHash.promise;
        }
        return "sha256:same-bytes";
      },
    );

    await hashStarted.promise;
    liveDraft = [];
    releaseHash.resolve();

    const result = await dedupePromise;
    expect(result.duplicates).toEqual([]);
    expect(result.kept).toEqual([{ ...incomingItem, contentDigest: "sha256:same-bytes" }]);
  });

  it("recomputes legacy unprefixed digests against versioned sha256 digests and fails open when unreadable", async () => {
    const legacySaved = makeItem("saved", {
      contentDigest: "a".repeat(64),
    });
    const sameBytesPaste = makeItem("paste-same", {
      contentDigest: "sha256:2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
    });
    const distinctPaste = makeItem("paste-distinct", {
      contentDigest: "sha256:different-bytes",
    });

    const deduped = await dedupeComposerAttachments(
      () => [legacySaved],
      [sameBytesPaste, distinctPaste],
      async (item) =>
        item.id === "saved"
          ? "sha256:2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"
          : undefined,
    );
    expect(deduped.duplicates.map(({ id }) => id)).toEqual(["paste-same"]);
    expect(deduped.kept.map(({ id }) => id)).toEqual(["paste-distinct"]);

    // When the legacy file can no longer be hashed, fail open and keep the incoming attachment.
    const unreadable = await dedupeComposerAttachments(
      () => [legacySaved],
      [sameBytesPaste],
      async () => undefined,
    );
    expect(unreadable.duplicates).toEqual([]);
    expect(unreadable.kept.map(({ id }) => id)).toEqual(["paste-same"]);
  });

  it("stops hashing and returns no duplicates when aborted mid-flight", async () => {
    const existingItem = makeItem("existing");
    const incomingItem = makeItem("incoming");
    let aborted = false;
    const digestsRead: string[] = [];

    const result = await dedupeComposerAttachments(
      () => [existingItem],
      [incomingItem],
      async (item) => {
        digestsRead.push(item.id);
        aborted = true;
        return "sha256:same-bytes";
      },
      () => aborted,
    );

    expect(digestsRead).toEqual(["existing"]);
    expect(result.duplicates).toEqual([]);
    expect(result.kept).toEqual([incomingItem]);
  });
});
