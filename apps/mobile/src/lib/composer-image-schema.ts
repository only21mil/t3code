import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { isAttachmentSha256Digest } from "@t3tools/client-runtime/state/attachments";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { PastedTextAttachmentSource } from "@t3tools/contracts/chatAttachment";

// Earlier builds stored an unprefixed SHA-256 of the base64 string; drop legacy digests on decode
// so raw-byte deduplication recomputes them from the persisted file.
const PersistedContentDigestSchema = Schema.optional(Schema.String).pipe(
  Schema.decodeTo(
    Schema.optional(Schema.String),
    SchemaTransformation.transformOptional({
      decode: (digest): Option.Option<string | undefined> =>
        Option.filter(digest, isAttachmentSha256Digest),
      encode: (digest) => digest,
    }),
  ),
);

export const DraftComposerImageAttachmentSchema = Schema.Struct({
  id: Schema.String,
  previewUri: Schema.String,
  type: Schema.Literal("image"),
  name: Schema.String,
  mimeType: Schema.String,
  sizeBytes: Schema.Number,
  fileUri: Schema.optional(Schema.String.check(Schema.isNonEmpty())),
  dataUrl: Schema.optional(Schema.String.check(Schema.isNonEmpty())),
  contentDigest: PersistedContentDigestSchema,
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
  contentDigest: PersistedContentDigestSchema,
  source: Schema.optional(PastedTextAttachmentSource),
  uploadedAttachmentId: Schema.optional(Schema.String),
  uploadEnvironmentId: Schema.optional(EnvironmentId),
});

export const DraftComposerAttachmentSchema = Schema.Union([
  DraftComposerImageAttachmentSchema,
  DraftComposerFileAttachmentSchema,
]);
