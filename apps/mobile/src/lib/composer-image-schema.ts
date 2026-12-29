import * as Schema from "effect/Schema";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { PastedTextAttachmentSource } from "@t3tools/contracts/chatAttachment";

export const DraftComposerImageAttachmentSchema = Schema.Struct({
  id: Schema.String,
  previewUri: Schema.String,
  type: Schema.Literal("image"),
  name: Schema.String,
  mimeType: Schema.String,
  sizeBytes: Schema.Number,
  fileUri: Schema.optional(Schema.String.check(Schema.isNonEmpty())),
  dataUrl: Schema.optional(Schema.String.check(Schema.isNonEmpty())),
  contentDigest: Schema.optional(Schema.String),
  uploadedAttachmentId: Schema.optional(Schema.String),
  uploadEnvironmentId: Schema.optional(EnvironmentId),
}).check(
  Schema.makeFilter(
    ({ fileUri, dataUrl }) =>
      fileUri !== undefined ||
      dataUrl !== undefined ||
      "Image attachment has no file or inline bytes.",
  ),
);

export const DraftComposerFileAttachmentSchema = Schema.Struct({
  id: Schema.String,
  type: Schema.Literal("file"),
  name: Schema.String,
  mimeType: Schema.String,
  sizeBytes: Schema.Number,
  fileUri: Schema.String,
  contentDigest: Schema.optional(Schema.String),
  source: Schema.optional(PastedTextAttachmentSource),
  uploadedAttachmentId: Schema.optional(Schema.String),
  uploadEnvironmentId: Schema.optional(EnvironmentId),
});

export const COMPOSER_ATTACHMENT_DIGEST_PREFIX = "sha256-bytes:";

export function formatComposerAttachmentDigest(hex: string): string {
  return `${COMPOSER_ATTACHMENT_DIGEST_PREFIX}${hex}`;
}

export function isCurrentComposerAttachmentDigest(digest: string | undefined): digest is string {
  return digest !== undefined && digest.startsWith(COMPOSER_ATTACHMENT_DIGEST_PREFIX);
}

export function stripLegacyComposerAttachmentDigest<
  T extends { readonly contentDigest?: string | undefined },
>(attachment: T): T {
  if (
    attachment.contentDigest === undefined ||
    isCurrentComposerAttachmentDigest(attachment.contentDigest)
  ) {
    return attachment;
  }
  const { contentDigest: _legacy, ...rest } = attachment;
  return rest as T;
}

export const DraftComposerAttachmentSchema = Schema.Union([
  DraftComposerImageAttachmentSchema,
  DraftComposerFileAttachmentSchema,
]);
