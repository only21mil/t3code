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
  formatComposerAttachmentDigest,
  insertInAddedOrder,
  isSameComposerAttachment,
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
  const makeFile = (
    id: string,
    overrides?: {
      readonly contentDigest?: string | undefined;
      readonly fileUri?: string | undefined;
    },
  ) => ({
    id,
    name: "report.pdf",
    mimeType: "application/pdf",
    sizeBytes: 128,
    fileUri: overrides?.fileUri ?? `file:///attachments/${id}.pdf`,
    ...(overrides?.contentDigest === undefined ? {} : { contentDigest: overrides.contentDigest }),
  });

  it("keeps distinct files with matching metadata, drops content duplicates, and fails open on unreadable digests", async () => {
    const digests = new Map<string, string | undefined>([
      ["file:///attachments/held.pdf", formatComposerAttachmentDigest("aaa")],
      ["file:///attachments/distinct.pdf", formatComposerAttachmentDigest("bbb")],
      ["file:///attachments/duplicate.pdf", formatComposerAttachmentDigest("aaa")],
      ["file:///attachments/unreadable.pdf", undefined],
    ]);
    const existing = [makeFile("held")];
    const dropped: string[] = [];

    const kept = await dedupeComposerAttachments(
      () => existing,
      [makeFile("distinct"), makeFile("duplicate"), makeFile("unreadable")],
      async (item) => digests.get(item.fileUri),
      (item) => dropped.push(item.id),
    );

    expect(kept.map((item) => item.id)).toEqual(["distinct", "unreadable"]);
    expect(dropped).toEqual(["duplicate"]);
  });

  it("recomputes legacy unprefixed digests before comparing with current raw-byte digests", async () => {
    const legacy = makeFile("legacy", { contentDigest: "legacy-base64-sha256" });
    const incoming = makeFile("pasted-again", {
      contentDigest: formatComposerAttachmentDigest("deadbeef"),
    });
    expect(isSameComposerAttachment(legacy, incoming)).toBe(false);

    const dropped: string[] = [];
    const kept = await dedupeComposerAttachments(
      () => [legacy],
      [incoming],
      async (item) =>
        item.fileUri === legacy.fileUri ? formatComposerAttachmentDigest("deadbeef") : undefined,
      (item) => dropped.push(item.id),
    );

    expect(kept).toEqual([]);
    expect(dropped).toEqual(["pasted-again"]);
  });

  it("rechecks against the live draft if the matching attachment is removed during hashing", async () => {
    const digestGate = Promise.withResolvers<void>();
    let live = [makeFile("held")];
    const dropped: string[] = [];

    const pending = dedupeComposerAttachments(
      () => live,
      [makeFile("incoming")],
      async (item) => {
        if (item.id === "held") await digestGate.promise;
        return formatComposerAttachmentDigest("same-bytes");
      },
      (item) => dropped.push(item.id),
    );

    // User removes the matching draft attachment while hashing is in flight.
    live = [];
    digestGate.resolve();

    const kept = await pending;
    expect(kept.map((item) => item.id)).toEqual(["incoming"]);
    expect(dropped).toEqual([]);
  });

  it("skips duplicate cleanup and returns all incoming attachments when aborted during hashing", async () => {
    const digestGate = Promise.withResolvers<void>();
    const controller = new AbortController();
    const dropped: string[] = [];
    const incoming = [makeFile("incoming")];

    const pending = dedupeComposerAttachments(
      () => [makeFile("held")],
      incoming,
      async () => {
        await digestGate.promise;
        return formatComposerAttachmentDigest("same-bytes");
      },
      (item) => dropped.push(item.id),
      controller.signal,
    );

    controller.abort();
    digestGate.resolve();

    const kept = await pending;
    expect(kept.map((item) => item.id)).toEqual(["incoming"]);
    expect(dropped).toEqual([]);
  });
});
