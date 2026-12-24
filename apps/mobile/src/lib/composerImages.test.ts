import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { ComposerAttachmentUploadState } from "./composerAttachmentUploadQueue";

const files = new Map<
  string,
  { base64: string; deleted: boolean; text?: string; mimeType?: string }
>();

const manipulator = vi.hoisted(() => {
  const state = { sourceSize: { width: 0, height: 0 }, renderedBase64: "cmVuZGVyZWQ=" };
  const manipulate = vi.fn((source: string | { width: number; height: number }) => {
    let size = typeof source === "string" ? state.sourceSize : source;
    const context = {
      release: vi.fn(),
      resize: vi.fn((next: { width: number; height: number }) => {
        size = next;
        return context;
      }),
      renderAsync: vi.fn(async () => ({
        ...size,
        release: vi.fn(),
        saveAsync: vi.fn(async (options: { format: string }) => {
          const uri = `file:///cache/rendered.${options.format}`;
          files.set(uri, { base64: state.renderedBase64, deleted: false });
          return { uri, base64: state.renderedBase64 };
        }),
      })),
    };
    return context;
  });
  return { state, manipulate };
});

vi.mock("expo-image-manipulator", () => ({
  ImageManipulator: { manipulate: manipulator.manipulate },
  SaveFormat: { JPEG: "jpeg", PNG: "png" },
}));

vi.mock("expo-file-system", () => ({
  File: class {
    readonly uri: string;
    readonly name: string;
    readonly parentDirectory: { readonly uri: string };

    constructor(parent: string | { readonly uri: string }, name?: string) {
      const parentUri = typeof parent === "string" ? parent : parent.uri;
      this.uri = name ? `${parentUri}/${name}` : parentUri;
      this.name = name ?? this.uri.split("/").at(-1) ?? "file";
      this.parentDirectory = { uri: this.uri.slice(0, -(this.name.length + 1)) };
    }

    get exists(): boolean {
      return files.has(this.uri) && files.get(this.uri)?.deleted === false;
    }

    get type(): string {
      return files.get(this.uri)?.mimeType ?? "";
    }

    get size(): number | null {
      const entry = files.get(this.uri);
      return entry && !entry.deleted
        ? Math.floor((entry.base64.replace(/=+$/, "").length * 3) / 4)
        : null;
    }

    async copy(destination: { readonly uri: string }): Promise<void> {
      const entry = files.get(this.uri);
      if (!entry) throw new Error("missing file");
      files.set(destination.uri, { ...entry });
    }

    async base64(): Promise<string> {
      const entry = files.get(this.uri);
      if (!entry || entry.deleted) {
        throw new Error("missing file");
      }
      return entry.base64;
    }

    delete(): void {
      const entry = files.get(this.uri);
      if (entry) {
        entry.deleted = true;
      }
    }

    create(): void {
      files.set(this.uri, { base64: "", deleted: false });
    }

    write(text: string): void {
      files.set(this.uri, { base64: "", deleted: false, text });
    }

    moveSync(destination: { readonly uri: string }): void {
      const entry = files.get(this.uri);
      if (!entry) throw new Error("missing staged file");
      files.set(destination.uri, entry);
      files.delete(this.uri);
    }
  },
  Directory: class {
    readonly uri: string;

    constructor(parent: string, name: string) {
      this.uri = `${parent}/${name}`;
    }

    create(): void {}
  },
  FileMode: { ReadOnly: "r", WriteOnly: "w" },
  Paths: { document: "file:///documents", cache: { uri: "file:///cache" } },
}));

vi.mock("expo-crypto", () => ({
  CryptoDigestAlgorithm: { SHA256: "SHA-256" },
  digestStringAsync: async (_algorithm: string, data: string) => `sha256:${data}`,
}));

vi.mock("./uuid", () => ({
  uuidv4: () => "attachment-id",
}));

const picked = vi.hoisted(() => ({
  assets: [] as Array<{ uri: string; name: string; mimeType: string; size: number }>,
}));
vi.mock("expo-document-picker", () => ({
  getDocumentAsync: async () => ({ canceled: false, assets: picked.assets }),
}));

import {
  convertPastedFilesToAttachments,
  convertPastedImagesToAttachments,
  pickComposerFiles,
} from "./composerImages";

const STORED = "file:///documents/t3-composer-attachments/attachment-id";

describe("native pasted image cleanup", () => {
  beforeEach(() => {
    files.clear();
    manipulator.state.renderedBase64 = "cmVuZGVyZWQ=";
  });

  it("preserves the reported image type of extensionless Android content URIs", async () => {
    const uri = "content://media/external/images/media/42";
    files.set(uri, { base64: "aGVsbG8=", deleted: false, mimeType: "image/jpeg" });

    const { attachments } = await convertPastedImagesToAttachments({
      uris: [uri],
      existingCount: 0,
    });

    expect(attachments).toEqual([
      expect.objectContaining({
        name: "pasted-image.jpeg",
        mimeType: "image/jpeg",
        fileUri: `${STORED}-pasted-image.jpeg`,
        previewUri: `${STORED}-pasted-image.jpeg`,
        contentDigest: "sha256:aGVsbG8=",
      }),
    ]);
    expect(attachments[0]).not.toHaveProperty("dataUrl");
    expect(files.get(`${STORED}-pasted-image.jpeg`)?.base64).toBe("aGVsbG8=");
    expect(files.get(uri)?.deleted).toBe(false);
  });

  it("renders unsupported images to JPEG and removes the cache file after attaching", async () => {
    const uri = "content://media/external/images/media/43";
    files.set(uri, { base64: "b3JpZ2luYWw=", deleted: false, mimeType: "image/heic" });
    manipulator.state.sourceSize = { width: 100, height: 100 };

    const { attachments } = await convertPastedImagesToAttachments({
      uris: [uri],
      existingCount: 0,
    });

    expect(attachments).toEqual([
      expect.objectContaining({
        name: "pasted-image.jpeg",
        mimeType: "image/jpeg",
        fileUri: `${STORED}-pasted-image.jpeg`,
      }),
    ]);
    expect(files.get(`${STORED}-pasted-image.jpeg`)?.base64).toBe("cmVuZGVyZWQ=");
    expect(files.get("file:///cache/rendered.jpeg")?.deleted).toBe(true);
    expect(files.get(uri)?.deleted).toBe(false);
  });

  it("stores owned pastes in an attachment file and deletes the source", async () => {
    const uri =
      "file:///private/var/mobile/Containers/Data/Application/app/tmp/t3-composer-paste/id.png";
    const gif =
      "file:///private/var/mobile/Containers/Data/Application/app/tmp/t3-composer-paste/anim.gif";
    files.set(uri, { base64: "aGVsbG8=", deleted: false });
    files.set(gif, { base64: "R0lGODlh", deleted: false });

    const { attachments } = await convertPastedImagesToAttachments({
      uris: [uri, gif],
      existingCount: 0,
    });

    expect(attachments).toEqual([
      expect.objectContaining({
        fileUri: `${STORED}-pasted-image.png`,
        previewUri: `${STORED}-pasted-image.png`,
      }),
      expect.objectContaining({ mimeType: "image/gif", fileUri: `${STORED}-pasted-image.gif` }),
    ]);
    expect(files.get(`${STORED}-pasted-image.png`)?.base64).toBe("aGVsbG8=");
    expect(files.get(`${STORED}-pasted-image.gif`)?.base64).toBe("R0lGODlh");
    expect(files.get(uri)?.deleted).toBe(true);
    expect(files.get(gif)?.deleted).toBe(true);
  });

  it("preserves images over 2000px without resizing when resizeImages is false", async () => {
    const header = new Uint8Array(24);
    header.set([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52,
    ]);
    new DataView(header.buffer).setUint32(16, 1080);
    new DataView(header.buffer).setUint32(20, 4000);
    const pngBase64 = Buffer.from(header).toString("base64");
    const uri = "content://media/external/images/media/44";
    files.set(uri, { base64: pngBase64, deleted: false, mimeType: "image/png" });
    manipulator.manipulate.mockClear();

    const { attachments } = await convertPastedImagesToAttachments({
      uris: [uri],
      existingCount: 0,
      resizeImages: false,
    });

    expect(attachments).toHaveLength(1);
    expect(files.get(`${STORED}-pasted-image.png`)?.base64).toBe(pngBase64);
    expect(manipulator.manipulate).not.toHaveBeenCalled();
  });

  it("converts HEIC without forcing a 2000px resize when resizeImages is false", async () => {
    const uri = "content://media/external/images/media/45";
    files.set(uri, { base64: "b3JpZ2luYWw=", deleted: false, mimeType: "image/heic" });
    manipulator.state.sourceSize = { width: 3024, height: 4032 };
    manipulator.manipulate.mockClear();

    const { attachments } = await convertPastedImagesToAttachments({
      uris: [uri],
      existingCount: 0,
      resizeImages: false,
    });

    expect(attachments).toHaveLength(1);
    expect(manipulator.manipulate).toHaveBeenCalledTimes(1);
    expect(manipulator.manipulate).toHaveBeenCalledWith(uri, undefined);
    const context = manipulator.manipulate.mock.results[0]?.value as {
      resize: ReturnType<typeof vi.fn>;
    };
    expect(context.resize).not.toHaveBeenCalled();
  });
});

it("names every picked or pasted file it could not attach", async () => {
  picked.assets = ["one.zip", "two.zip", "fine.zip"].map((name) => {
    const uri = `file:///cache/${name}`;
    const size = name === "fine.zip" ? 3 : 3000;
    files.set(uri, { base64: "A".repeat((size * 4) / 3), deleted: false });
    return { uri, name, mimeType: "application/zip", size };
  });
  const result = await pickComposerFiles({ existingCount: 0, maxBytes: 1000 });
  expect(result.files.map(({ name }) => name)).toEqual(["fine.zip"]);
  expect(result.error).toBe(
    "'one.zip' exceeds the 1000 bytes attachment limit.\n\n'two.zip' exceeds the 1000 bytes attachment limit.",
  );

  // Pictures and other files of one paste share the five reasons.
  const { problems } = await convertPastedImagesToAttachments({ uris: ["gone-1", "gone-2"] });
  const pasted = await convertPastedFilesToAttachments({
    uris: [1, 2, 3, 4, 5].map(
      (n) => `file:///t3-composer-paste/0F4C2A52-9A31-4F0E-8C55-1B2D3E4F5A6B-${n}.zip`,
    ),
    maxBytes: undefined,
    imageProblems: problems,
  });
  expect(pasted.error?.split("\n\n")).toEqual([
    "Could not read a pasted image.",
    "This server does not support file attachments.",
    "More files could not be attached.",
  ]);

  // One of a review comment's 100 slots is free, and the first picture is unreadable.
  const review = await convertPastedImagesToAttachments({
    uris: ["gone-1", "over-1", "over-2"],
    existingCount: 99,
  });
  expect(review.error?.split("\n\n")).toEqual([
    "You can attach up to 100 attachments per message.",
    "Could not read a pasted image.",
  ]);
});

describe("composerStripAttachments", () => {
  const image = {
    id: "img-1",
    type: "image" as const,
    name: "shot.jpg",
    mimeType: "image/jpeg",
    sizeBytes: 10,
    dataUrl: "",
  };
  const video = {
    id: "vid-1",
    type: "file" as const,
    name: "clip.mp4",
    mimeType: "video/mp4",
    sizeBytes: 20,
    fileUri: "file:///clip.mp4",
  };
  const doc = {
    id: "doc-1",
    type: "file" as const,
    name: "notes.txt",
    mimeType: "text/plain",
    sizeBytes: 5,
    fileUri: "file:///notes.txt",
  };

  it("keeps media beside a document rather than dropping the whole strip", async () => {
    const { composerStripAttachments } = await import("./composerImages");
    expect(
      composerStripAttachments([doc, image, video] as never, () => ({
        status: "uploading",
        progress: 0.5,
      })).map((a) => a.id),
    ).toEqual(["img-1", "vid-1"]);
  });

  it("shows a document whose upload failed until its retry finishes", async () => {
    const { composerStripAttachments } = await import("./composerImages");
    const strip = (upload: ComposerAttachmentUploadState) =>
      composerStripAttachments([doc, image] as never, (a) =>
        a.id === "doc-1" ? upload : undefined,
      ).map((a) => a.id);
    expect(strip({ status: "failed", reason: "Service unavailable" })).toEqual(["doc-1", "img-1"]);
    expect(strip({ status: "uploading", progress: 0.4, retrying: true })).toEqual([
      "doc-1",
      "img-1",
    ]);
    expect(strip({ status: "ready" })).toEqual(["img-1"]);
  });
});
