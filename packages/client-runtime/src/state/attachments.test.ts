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
  const file = (id: string, overrides?: { readonly contentDigest?: string }) => ({
    id,
    name: "report.pdf",
    mimeType: "application/pdf",
    sizeBytes: 12,
    fileUri: `file:///documents/t3-composer-attachments/${id}-report.pdf`,
    ...overrides,
  });

  it("keeps distinct files with matching metadata, drops identical ones, and fails open without a digest", async () => {
    const a = file("a");
    const bSame = file("b");
    const cDiff = file("c");
    const dUnreadable = file("d");
    const digests: Record<string, string | undefined> = {
      [a.fileUri]: "sha256-bytes:aaa",
      [bSame.fileUri]: "sha256-bytes:aaa",
      [cDiff.fileUri]: "sha256-bytes:ccc",
      [dUnreadable.fileUri]: undefined,
    };
    const dropped: string[] = [];

    const kept = await dedupeComposerAttachments(
      [a],
      [bSame, cDiff, dUnreadable],
      async (item) => digests[item.fileUri],
      (item) => dropped.push(item.id),
    );

    expect(kept.map((item) => item.id)).toEqual(["c", "d"]);
    expect(kept[0]?.contentDigest).toBe("sha256-bytes:ccc");
    expect(dropped).toEqual(["b"]);
  });

  it("rechecks against the live draft when the matching attachment is removed during hashing", async () => {
    const a = file("a");
    const b = file("b");
    let live = [a];
    const hashStarted = Promise.withResolvers<void>();
    const releaseHash = Promise.withResolvers<void>();
    const dropped: string[] = [];

    const pending = dedupeComposerAttachments(
      () => live,
      [b],
      async (item) => {
        if (item.id === "a") {
          hashStarted.resolve();
          await releaseHash.promise;
        }
        return "sha256-bytes:same";
      },
      (item) => dropped.push(item.id),
    );

    await hashStarted.promise;
    live = [];
    releaseHash.resolve();

    const kept = await pending;
    expect(kept.map((item) => item.id)).toEqual(["b"]);
    expect(dropped).toEqual([]);
  });

  it("deduplicates against a colliding attachment added to the live draft during hashing", async () => {
    const a = file("a");
    const b = file("b");
    const c = file("c");
    let live = [a];
    const hashStarted = Promise.withResolvers<void>();
    const releaseHash = Promise.withResolvers<void>();
    const dropped: string[] = [];

    const pending = dedupeComposerAttachments(
      () => live,
      [b],
      async (item) => {
        if (item.id === "a") {
          hashStarted.resolve();
          await releaseHash.promise;
          return "sha256-bytes:aaa";
        }
        return "sha256-bytes:bbb";
      },
      (item) => dropped.push(item.id),
    );

    await hashStarted.promise;
    live = [a, c];
    releaseHash.resolve();

    const kept = await pending;
    expect(kept).toEqual([]);
    expect(dropped).toEqual(["b"]);
  });
});
