import * as NodeZlib from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  compressImageForStash,
  compressImageToByteLimit,
  createComposerImageThumbnail,
  MAX_COMPRESSIBLE_SOURCE_BYTES,
  MAX_STASH_IMAGE_DATA_URL_CHARS,
  prepareImageForAttachment,
  readFileAsDataUrl,
  resetImageWorkerForTests,
} from "./imageCompression";
import {
  IMAGE_ATTACHMENT_PREPARATION_TIMEOUT_MS,
  ImageAttachmentTimeoutError,
} from "@t3tools/client-runtime/image-attachment-size";
import { readComposerImageBytes } from "../components/chat/composerAttachmentFiles";

import type { SnapShotSource } from "@t3tools/contracts/chatAttachment";
import { hydrateImagesFromPersisted } from "../composerDraftStore";
import { readImageColorSpace } from "./imageCanvas";
import { resizeSnapShotSource } from "./snapShotSource";

const mocks = vi.hoisted(() => ({
  heicTo: vi.fn(),
}));

vi.mock("./heicDecoder", () => ({
  loadHeicDecoder: async () => ({ heicTo: mocks.heicTo }),
}));

const originalCreateImageBitmap = globalThis.createImageBitmap;
const originalOffscreenCanvas = globalThis.OffscreenCanvas;

beforeEach(() => {
  vi.stubGlobal(
    "FileReader",
    class extends EventTarget {
      result: string | null = null;
      error: unknown = null;
      async readAsDataURL(blob: Blob) {
        try {
          const bytes = await blob.arrayBuffer();
          this.result = `data:${blob.type || "application/octet-stream"};base64,${Buffer.from(bytes).toString("base64")}`;
          this.dispatchEvent(new Event("load"));
        } catch (error) {
          this.error = error;
          this.dispatchEvent(new Event("error"));
        }
      }
    },
  );
});

function makeFile(sizeBytes: number, type = "image/png"): File {
  return new File([new Uint8Array(sizeBytes).fill(7)], "shot.png", { type });
}

function makeHeicFile(options?: {
  name?: string;
  type?: string;
  width?: number;
  height?: number;
  lastModified?: number;
  paddingBytes?: number;
}): File {
  const encoder = new TextEncoder();
  const makeBox = (name: string, ...contents: Uint8Array[]) => {
    const bytes = new Uint8Array(8 + contents.reduce((size, content) => size + content.length, 0));
    new DataView(bytes.buffer).setUint32(0, bytes.length);
    bytes.set(encoder.encode(name), 4);
    let offset = 8;
    for (const content of contents) {
      bytes.set(content, offset);
      offset += content.length;
    }
    return bytes;
  };

  const dimensions = new Uint8Array(12);
  const view = new DataView(dimensions.buffer);
  view.setUint32(4, options?.width ?? 4000);
  view.setUint32(8, options?.height ?? 3000);
  const properties = makeBox("iprp", makeBox("ipco", makeBox("ispe", dimensions)));

  return new File(
    [
      makeBox("ftyp", encoder.encode("heic"), new Uint8Array(4)),
      ...(options?.paddingBytes ? [makeBox("free", new Uint8Array(options.paddingBytes))] : []),
      makeBox("meta", new Uint8Array(4), properties),
    ],
    options?.name ?? "photo.heic",
    {
      type: options?.type ?? "image/heic",
      ...(options?.lastModified !== undefined ? { lastModified: options.lastModified } : {}),
    },
  );
}

function stubCanvasPipeline(
  sizeForQuality: (quality: number) => number,
  options?: { supportsWebp?: boolean; htmlCanvas?: boolean },
) {
  const supportsWebp = options?.supportsWebp ?? true;
  const close = vi.fn();
  const fillRect = vi.fn();
  const canvasSizes: Array<{ width: number; height: number }> = [];
  vi.stubGlobal(
    "createImageBitmap",
    vi.fn(async () => ({ width: 4000, height: 3000, close })),
  );
  vi.stubGlobal(
    "OffscreenCanvas",
    class {
      constructor(
        public width: number,
        public height: number,
      ) {
        canvasSizes.push({ width, height });
      }
      getContext() {
        return {
          fillStyle: "",
          fillRect,
          drawImage: vi.fn(),
        };
      }
      async convertToBlob({ type, quality }: { type: string; quality: number }) {
        const resolvedType = type === "image/webp" && !supportsWebp ? "image/png" : type;
        return new Blob([new Uint8Array(sizeForQuality(quality))], { type: resolvedType });
      }
    },
  );
  if (options?.htmlCanvas) {
    const Canvas = globalThis.OffscreenCanvas;
    class HtmlCanvas extends Canvas {
      toBlob(callback: BlobCallback, type: string, quality: number) {
        void this.convertToBlob({ type, quality }).then(callback);
      }
    }
    vi.stubGlobal("OffscreenCanvas", undefined);
    vi.stubGlobal("HTMLCanvasElement", HtmlCanvas);
    vi.stubGlobal("document", { createElement: () => new HtmlCanvas(0, 0) });
  }
  return { close, fillRect, canvasSizes };
}

afterEach(() => {
  resetImageWorkerForTests();
  vi.useRealTimers();
  mocks.heicTo.mockReset();
  vi.unstubAllGlobals();
  globalThis.createImageBitmap = originalCreateImageBitmap;
  globalThis.OffscreenCanvas = originalOffscreenCanvas;
});

describe("compressImageForStash", () => {
  it("keeps the exact data URL budget boundary and original bytes", async () => {
    const original = makeFile(3);
    const dataUrl = "data:image/png;base64,BwcH";

    const result = await compressImageForStash(original, dataUrl.length);

    expect(result.ok && result.image.dataUrl).toBe(dataUrl);
    expect(result.ok && result.image.recompressed).toBe(false);
    expect(await compressImageForStash(original, dataUrl.length - 1)).toEqual({
      ok: false,
      reason: "too-large",
    });
  });

  it("re-encodes an oversized image to WebP within the budget", async () => {
    const { close, fillRect } = stubCanvasPipeline(() => 120_000);

    const result = await compressImageForStash(makeFile(4_000_000));

    expect(result.ok).toBe(true);
    expect(result.ok && result.image.recompressed).toBe(true);
    expect(result.ok && result.image.mimeType).toBe("image/webp");
    expect(result.ok && result.image.dataUrl.length <= MAX_STASH_IMAGE_DATA_URL_CHARS).toBe(true);
    expect(result.ok && result.image.sizeBytes).toBeLessThan(4_000_000);
    expect(fillRect).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalled();
  });

  it("falls back to JPEG with a white matte when WebP encoding is unavailable", async () => {
    const { fillRect } = stubCanvasPipeline(() => 120_000, { supportsWebp: false });

    const result = await compressImageForStash(makeFile(4_000_000));

    expect(result.ok && result.image.recompressed).toBe(true);
    expect(result.ok && result.image.mimeType).toBe("image/jpeg");
    expect(fillRect).toHaveBeenCalled();
  });

  it("steps quality down until the encoded image fits", async () => {
    const { close } = stubCanvasPipeline((quality) => (quality <= 0.68 ? 400_000 : 3_000_000));

    const result = await compressImageForStash(makeFile(9_000_000));

    expect(result.ok && result.image.recompressed).toBe(true);
    expect(result.ok && result.image.dataUrl.length <= MAX_STASH_IMAGE_DATA_URL_CHARS).toBe(true);
    expect(close).toHaveBeenCalled();
  });

  it("reports too-large when even the smallest encoding overflows the budget", async () => {
    const { close } = stubCanvasPipeline(() => 8_000_000);

    const result = await compressImageForStash(makeFile(9_000_000));

    expect(result).toEqual({ ok: false, reason: "too-large" });
    expect(close).toHaveBeenCalled();
  });

  it("compressImageToByteLimit refuses sources above the decode-safety ceiling", async () => {
    const bitmapSpy = vi.fn();
    vi.stubGlobal("createImageBitmap", bitmapSpy);

    const result = await compressImageToByteLimit(
      makeFile(MAX_COMPRESSIBLE_SOURCE_BYTES + 1),
      10 * 1024 * 1024,
    );

    expect(result).toEqual({ ok: false, reason: "too-large" });
    expect(bitmapSpy).not.toHaveBeenCalled();
  });
});

describe("HEIC attachment preparation", () => {
  it("converts a HEIC photo with a missing MIME type into a named JPEG", async () => {
    const original = makeHeicFile({
      name: "IMG_1234.HEIC",
      type: "",
      lastModified: 123,
    });
    const { close } = stubCanvasPipeline(() => 4);
    vi.mocked(createImageBitmap).mockRejectedValue(new Error("HEIC is not supported natively"));
    mocks.heicTo.mockResolvedValueOnce({ width: 4000, height: 3000, close });

    const result = await prepareImageForAttachment(original, 1024);

    expect(mocks.heicTo).toHaveBeenCalledWith({
      blob: original,
      type: "bitmap",
    });
    expect(result.ok && result.file.name).toBe("IMG_1234.jpg");
    expect(result.ok && result.file.type).toBe("image/jpeg");
    expect(result.ok && result.file.size).toBe(4);
    expect(result.ok && result.file.lastModified).toBe(123);
    expect(result.ok && result.recompressed).toBe(true);
  });
});

describe("attachment max edge", () => {
  const u32 = (n: number) => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
  const u16 = (n: number) => [(n >>> 8) & 0xff, n & 0xff];
  const pngHeader = (width: number, height: number) => [
    0x89,
    0x50,
    0x4e,
    0x47,
    0x0d,
    0x0a,
    0x1a,
    0x0a,
    ...u32(13),
    0x49,
    0x48,
    0x44,
    0x52,
    ...u32(width),
    ...u32(height),
    8,
    6,
    0,
    0,
    0,
  ];
  const jpegHeader = (width: number, height: number) => [
    0xff,
    0xd8,
    0xff,
    0xc0,
    ...u16(17),
    8,
    ...u16(height),
    ...u16(width),
  ];
  const image = (header: number[], name: string, type: string) =>
    new File([new Uint8Array([...header, ...new Uint8Array(2048).fill(7)])], name, { type });

  function stubDecoder(bitmapSize: { width: number; height: number }, maxEncodableEdge = Infinity) {
    const decode = vi.fn(async () => ({ ...bitmapSize, close: vi.fn() }));
    const canvases: Array<{ width: number; height: number }> = [];
    const encodes: Array<{ type: string; quality: number }> = [];
    const fillRect = vi.fn();
    vi.stubGlobal("createImageBitmap", decode);
    vi.stubGlobal(
      "OffscreenCanvas",
      class {
        constructor(
          public width: number,
          public height: number,
        ) {
          canvases.push({ width, height });
        }
        getContext() {
          return { fillRect, drawImage: vi.fn() };
        }
        async convertToBlob(options: { type: string; quality: number }) {
          encodes.push(options);
          const bytes =
            Math.max(this.width, this.height) > maxEncodableEdge ? 12 * 1024 * 1024 : 500_000;
          return new Blob([new Uint8Array(bytes)], { type: options.type });
        }
      },
    );
    return { decode, canvases, encodes, fillRect };
  }

  it("scales a large PNG screenshot under the byte cap to 2000px and keeps it a PNG", async () => {
    const { decode, canvases, encodes, fillRect } = stubDecoder({ width: 3024, height: 1964 });
    const original = image(pngHeader(3024, 1964), "shot.png", "image/png");

    const result = await prepareImageForAttachment(original, 10 * 1024 * 1024);

    expect(decode).toHaveBeenCalledExactlyOnceWith(original, { imageOrientation: "from-image" });
    expect(canvases).toEqual([{ width: 2000, height: 1299 }]);
    expect(encodes.map(({ type }) => type)).toEqual(["image/png"]);
    expect(fillRect).not.toHaveBeenCalled();
    expect(result.ok && result.recompressed).toBe(true);
    expect(result.ok && result.imageSize).toEqual({ width: 2000, height: 1299 });
    expect(result.ok && result.file.name).toBe("shot.png");
    expect(result.ok && result.file.type).toBe("image/png");
  });

  it("scales a rotated JPEG by its displayed size and keeps it a JPEG", async () => {
    const { canvases, encodes } = stubDecoder({ width: 3024, height: 4032 });
    const original = image(jpegHeader(4032, 3024), "photo.jpg", "image/jpeg");

    const result = await prepareImageForAttachment(original, 10 * 1024 * 1024);

    expect(canvases).toEqual([{ width: 1500, height: 2000 }]);
    expect(encodes).toEqual([{ type: "image/jpeg", quality: 0.92 }]);
    expect(result.ok && result.file.type).toBe("image/jpeg");
    expect(result.ok && result.imageSize).toEqual({ width: 1500, height: 2000 });
  });

  it.each([{ label: "a 2000px PNG", header: pngHeader(2000, 1200), type: "image/png" }])(
    "passes $label through unchanged",
    async ({ header, type }) => {
      stubDecoder({ width: 2000, height: 1200 });
      const original = image(header, "image", type);

      const result = await prepareImageForAttachment(original, 10 * 1024 * 1024);

      expect(result.ok && result.file).toBe(original);
      expect(result.ok && result.recompressed).toBe(false);
    },
  );

  it("keeps images over 2000px untouched when resizing is disabled", async () => {
    const { canvases } = stubDecoder({ width: 3024, height: 4032 });
    const original = image(pngHeader(3024, 4032), "tall.png", "image/png");

    const result = await prepareImageForAttachment(original, 10 * 1024 * 1024, { resize: false });

    expect(result.ok && result.file).toBe(original);
    expect(result.ok && result.recompressed).toBe(false);
    expect(canvases).toEqual([]);
  });

  it("reencodes oversized files starting at original dimensions when resizing is disabled", async () => {
    const { canvases } = stubDecoder({ width: 3200, height: 2400 });
    const original = makeFile(12 * 1024 * 1024);

    const result = await compressImageToByteLimit(original, 10 * 1024 * 1024, { resize: false });

    expect(result.ok && result.recompressed).toBe(true);
    expect(result.ok && result.imageSize).toEqual({ width: 3200, height: 2400 });
    expect(canvases).toEqual([{ width: 3200, height: 2400 }]);
  });

  it("keeps shrinking down to 2000px fallback dimensions when resize is disabled and larger encodings exceed budget", async () => {
    const { canvases } = stubDecoder({ width: 8000, height: 6000 }, 2000);

    const result = await compressImageToByteLimit(makeFile(15 * 1024 * 1024), 10 * 1024 * 1024, {
      resize: false,
    });

    expect(result.ok && result.recompressed).toBe(true);
    expect(result.ok && result.imageSize).toEqual({ width: 2000, height: 1500 });
    expect(canvases).toEqual([
      { width: 8000, height: 6000 },
      { width: 6000, height: 4500 },
      { width: 4400, height: 3300 },
      { width: 2000, height: 1500 },
    ]);
  });

  it.each([false, true])("attaches a small PNG only if it decodes: %s", async (decodes) => {
    const { decode } = stubDecoder({ width: 800, height: 600 });
    if (!decodes) decode.mockRejectedValueOnce(new Error("The source image could not be decoded."));
    const original = new File([new Uint8Array(pngHeader(800, 600))], "shot.png", {
      type: "image/png",
    });

    const result = await prepareImageForAttachment(original, 10 * 1024 * 1024);

    expect(result).toEqual(
      decodes
        ? { ok: true, file: original, recompressed: false }
        : { ok: false, reason: "unreadable" },
    );
  });
});

describe("snapshot coordinates after compression", () => {
  const source: SnapShotSource = {
    kind: "snap-shot",
    capturedAt: "2026-09-01T00:00:00.000Z",
    appName: "Editor",
    windowTitle: "main.ts",
    accessibility: {
      format: "element-tree",
      coordinateSpace: "captured-image",
      imageSize: { width: 2560, height: 1600 },
      truncated: false,
      root: {
        role: "window",
        bounds: { x: 0, y: 0, width: 2560, height: 1600 },
        children: [
          {
            role: "button",
            name: "Save",
            bounds: { x: 2400, y: 1400, width: 100, height: 100 },
            children: [],
          },
          { role: "static_text", name: "Untitled", bounds: null, children: [] },
        ],
      },
    },
  };

  it("rescales the source and restores it with the compressed delivery image", async () => {
    stubCanvasPipeline(() => 100);
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn(async () => ({ width: 2560, height: 1600, close: vi.fn() })),
    );
    const original = makeFile(2000);
    const compressed = await compressImageToByteLimit(original, 1000);
    expect(compressed.ok).toBe(true);
    if (!compressed.ok) throw new Error("Compression failed");
    const image = {
      ...compressed,
      mimeType: compressed.file.type,
      sizeBytes: compressed.file.size,
      dataUrl: `data:${compressed.file.type};base64,${Buffer.from(await compressed.file.arrayBuffer()).toString("base64")}`,
    };
    expect(image.imageSize).toEqual({ width: 2000, height: 1250 });
    const resized = resizeSnapShotSource(source, image.imageSize);
    const [restored] = hydrateImagesFromPersisted([
      {
        id: "capture",
        name: "window.webp",
        mimeType: image.mimeType,
        sizeBytes: image.sizeBytes,
        dataUrl: image.dataUrl,
        source: resized,
      },
    ]);
    expect(restored?.source?.accessibility).toMatchObject({
      imageSize: { width: 2000, height: 1250 },
      root: {
        bounds: { x: 0, y: 0, width: 2000, height: 1250 },
        children: [{ bounds: { x: 1875, y: 1094, width: 78, height: 78 } }, { bounds: null }],
      },
    });
    expect(source.accessibility).toMatchObject({ imageSize: { width: 2560, height: 1600 } });
  });
});

describe("readImageColorSpace", () => {
  const pngSignature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  const encoder = new TextEncoder();

  function iccProfile(
    primaries: ReadonlyArray<readonly [number, number, number, number]>,
  ): Uint8Array<ArrayBuffer> {
    const profile = new DataView(new ArrayBuffer(132 + primaries.length * 32));
    profile.setUint32(128, primaries.length);
    primaries.forEach(([signature, ...xyz], index) => {
      const tag = 132 + primaries.length * 12 + index * 20;
      profile.setUint32(132 + index * 12, signature);
      profile.setUint32(136 + index * 12, tag);
      profile.setUint32(140 + index * 12, 20);
      profile.setUint32(tag, 0x58595a20);
      xyz.forEach((value, axis) => profile.setInt32(tag + 8 + axis * 4, Math.round(value * 65536)));
    });
    return new Uint8Array(profile.buffer);
  }

  const displayP3Profile = iccProfile([
    [0x7258595a, 0.5151, 0.2412, -0.0011],
    [0x6758595a, 0.292, 0.6922, 0.0419],
    [0x6258595a, 0.1571, 0.0666, 0.7841],
  ]);
  const srgbProfile = iccProfile([
    [0x7258595a, 0.4361, 0.2225, 0.0139],
    [0x6758595a, 0.3851, 0.7169, 0.0971],
    [0x6258595a, 0.1431, 0.0606, 0.7141],
  ]);

  function pngChunk(type: string, data: Uint8Array): Uint8Array<ArrayBuffer> {
    const chunk = new Uint8Array(12 + data.length);
    new DataView(chunk.buffer).setUint32(0, data.length);
    chunk.set(encoder.encode(type), 4);
    chunk.set(data, 8);
    return chunk;
  }

  function iccpChunk(name: string, profile: Uint8Array): Uint8Array<ArrayBuffer> {
    const nameBytes = encoder.encode(name);
    const compressed = NodeZlib.deflateSync(profile);
    const data = new Uint8Array(nameBytes.length + 2 + compressed.length);
    data.set(nameBytes, 0);
    data[nameBytes.length] = 0;
    data[nameBytes.length + 1] = 0;
    data.set(compressed, nameBytes.length + 2);
    return pngChunk("iCCP", data);
  }

  const cicp = (...bytes: number[]) => pngChunk("cICP", new Uint8Array(bytes));
  const idat = () => pngChunk("IDAT", new Uint8Array([0]));
  const pngFrom = (...chunks: Uint8Array<ArrayBuffer>[]) =>
    new Blob([new Uint8Array(pngSignature), ...chunks, idat()]);

  it.each([
    [
      "Display P3 cICP after sRGB iCCP",
      "display-p3",
      [iccpChunk("sRGB", srgbProfile), cicp(12, 13, 0, 1)],
    ],
    [
      "sRGB cICP after Display P3 iCCP",
      "srgb",
      [iccpChunk("Display P3", displayP3Profile), cicp(1, 13, 0, 1)],
    ],
    [
      "narrow-range cICP before Display P3 iCCP",
      "display-p3",
      [cicp(1, 13, 0, 0), iccpChunk("Display P3", displayP3Profile)],
    ],
  ] as const)("resolves PNG %s as %s", async (_, expected, chunks) => {
    await expect(readImageColorSpace(pngFrom(...chunks))).resolves.toBe(expected);
  });
});

describe("stalled image read timeouts", () => {
  function makeStalledFile(name: string, type = "image/png"): File {
    const file = new File([new Uint8Array(256).fill(1)], name, { type });
    const never = new Promise<ArrayBuffer>(() => {});
    file.arrayBuffer = () => never;
    const originalSlice = file.slice.bind(file);
    file.slice = (start?: number, end?: number, contentType?: string) => {
      const sliced = originalSlice(start, end, contentType);
      sliced.arrayBuffer = () => never;
      return sliced;
    };
    return file;
  }

  it("times out a wedged worker, terminates it, recovers a healthy bystander, and serves the next image", async () => {
    vi.useFakeTimers();
    const workers: Array<{
      terminated: boolean;
      posted: Array<{ id: number; task: { kind: string; file?: Blob } }>;
      reply: (data: { id: number; value: unknown }) => void;
    }> = [];
    const mainThreadDecode = vi.fn(async () => ({ width: 800, height: 600, close: vi.fn() }));
    vi.stubGlobal("createImageBitmap", mainThreadDecode);
    vi.stubGlobal(
      "OffscreenCanvas",
      class {
        getContext() {
          return { drawImage: vi.fn() };
        }
      },
    );
    vi.stubGlobal(
      "Worker",
      class extends EventTarget {
        terminated = false;
        posted: Array<{ id: number; task: { kind: string; file?: Blob } }> = [];
        constructor() {
          super();
          workers.push({
            get terminated() {
              return self.terminated;
            },
            set terminated(value: boolean) {
              self.terminated = value;
            },
            posted: this.posted,
            reply: (data) => this.dispatchEvent(new MessageEvent("message", { data })),
          });
          const self = this;
        }
        postMessage(message: { id: number; task: { kind: string; file?: Blob } }) {
          this.posted.push(message);
          // Respond automatically on any fresh worker spawned after the wedged first worker.
          if (workers.length > 1) {
            queueMicrotask(() => {
              if (this.terminated) return;
              if (message.task.kind === "fit") {
                this.dispatchEvent(
                  new MessageEvent("message", { data: { id: message.id, value: null } }),
                );
              } else if (message.task.kind === "decode") {
                this.dispatchEvent(
                  new MessageEvent("message", { data: { id: message.id, value: true } }),
                );
              } else if (message.task.kind === "thumbnail") {
                this.dispatchEvent(
                  new MessageEvent("message", {
                    data: { id: message.id, value: "data:image/png;base64,ok" },
                  }),
                );
              }
            });
          }
        }
        terminate() {
          this.terminated = true;
        }
      },
    );

    const stalled = makeFile(512);
    const healthy = makeFile(512);
    const stalledPrep = prepareImageForAttachment(stalled, 10 * 1024 * 1024);
    const stalledThumb = createComposerImageThumbnail(stalled);
    // Healthy sibling queued while the first worker is wedged on the stalled file.
    await vi.advanceTimersByTimeAsync(5_000);
    const healthyPrep = prepareImageForAttachment(healthy, 10 * 1024 * 1024);

    expect(workers).toHaveLength(1);
    expect(workers[0]?.terminated).toBe(false);

    await vi.advanceTimersByTimeAsync(IMAGE_ATTACHMENT_PREPARATION_TIMEOUT_MS - 5_000);

    await expect(stalledPrep).resolves.toEqual({ ok: false, reason: "unreadable" });
    await expect(stalledThumb).resolves.toBeNull();
    // Stalled worker was terminated without falling back to the main thread.
    expect(workers[0]?.terminated).toBe(true);
    expect(mainThreadDecode).not.toHaveBeenCalled();
    // Healthy bystander recovered on a fresh worker, and subsequent images succeed too.
    await expect(healthyPrep).resolves.toEqual({ ok: true, file: healthy, recompressed: false });
    expect(workers).toHaveLength(2);
    expect(workers[1]?.terminated).toBe(false);

    const nextImage = makeFile(512);
    await expect(prepareImageForAttachment(nextImage, 10 * 1024 * 1024)).resolves.toEqual({
      ok: true,
      file: nextImage,
      recompressed: false,
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps a same-file attachment alive across thumbnail timeout and multiple worker resets", async () => {
    vi.useFakeTimers();
    const mainThreadDecode = vi.fn(async () => ({ width: 800, height: 600, close: vi.fn() }));
    vi.stubGlobal("createImageBitmap", mainThreadDecode);
    vi.stubGlobal(
      "OffscreenCanvas",
      class {
        getContext() {
          return { drawImage: vi.fn() };
        }
      },
    );
    let workerCount = 0;
    vi.stubGlobal(
      "Worker",
      class extends EventTarget {
        readonly index = ++workerCount;
        terminated = false;
        postMessage(message: { id: number; task: { kind: string; file?: Blob } }) {
          // Workers 1 and 2 stay wedged; worker 3 (after two resets) answers healthy tasks.
          if (this.index < 3) return;
          queueMicrotask(() => {
            if (this.terminated) return;
            const value = message.task.kind === "decode" ? true : null;
            this.dispatchEvent(new MessageEvent("message", { data: { id: message.id, value } }));
          });
        }
        terminate() {
          this.terminated = true;
        }
      },
    );

    const sibling = makeFile(512);
    const otherStalled = makeFile(512);
    // Tile B's thumbnail mounts at t=0, another stalled tile starts at t=5s, and tile B's
    // attachment preparation begins sequentially at t=12s with its own full 20s budget.
    const siblingThumb = createComposerImageThumbnail(sibling);
    await vi.advanceTimersByTimeAsync(5_000);
    const otherPrep = prepareImageForAttachment(otherStalled, 10 * 1024 * 1024);
    await vi.advanceTimersByTimeAsync(7_000);
    const siblingPrep = prepareImageForAttachment(sibling, 10 * 1024 * 1024);

    // At t=20s siblingThumb expires (worker 1 resets); at t=25s otherPrep expires (worker 2 resets).
    // siblingPrep still has 7s left and must survive both resets on worker 3 without main-thread fallback.
    await vi.advanceTimersByTimeAsync(IMAGE_ATTACHMENT_PREPARATION_TIMEOUT_MS - 12_000);
    await expect(siblingThumb).resolves.toBeNull();
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(otherPrep).resolves.toEqual({ ok: false, reason: "unreadable" });
    await expect(siblingPrep).resolves.toEqual({ ok: true, file: sibling, recompressed: false });
    expect(workerCount).toBe(3);
    expect(mainThreadDecode).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("gives queued HEIC files their own turn budget, frees the queue on abort, and allows retries", async () => {
    vi.useFakeTimers();
    const { close } = stubCanvasPipeline(() => 4);
    vi.mocked(createImageBitmap).mockRejectedValue(new Error("HEIC is not supported natively"));
    mocks.heicTo.mockImplementation(async () => ({ width: 800, height: 600, close }));

    // 1) Stalled HEIC A and B time out sequentially; healthy HEIC C pasted at 5s still succeeds at 40s.
    const stalledA = makeStalledFile("a.heic", "image/heic");
    const stalledB = makeStalledFile("b.heic", "image/heic");
    const healthyC = makeHeicFile({ name: "c.heic" });
    const prepA = prepareImageForAttachment(stalledA, 10 * 1024 * 1024);
    const prepB = prepareImageForAttachment(stalledB, 10 * 1024 * 1024);
    await vi.advanceTimersByTimeAsync(5_000);
    const prepC = prepareImageForAttachment(healthyC, 10 * 1024 * 1024);

    await vi.advanceTimersByTimeAsync(IMAGE_ATTACHMENT_PREPARATION_TIMEOUT_MS - 5_000);
    await expect(prepA).resolves.toEqual({ ok: false, reason: "unreadable" });
    await vi.advanceTimersByTimeAsync(IMAGE_ATTACHMENT_PREPARATION_TIMEOUT_MS);
    await expect(prepB).resolves.toEqual({ ok: false, reason: "unreadable" });
    await expect(prepC).resolves.toMatchObject({ ok: true, recompressed: true });

    // 2) Removing stuck HEIC tiles A and B at 2s (even when thumbnails queued first) frees C immediately.
    const stuckA = makeStalledFile("stuck-a.heic", "image/heic");
    const stuckB = makeStalledFile("stuck-b.heic", "image/heic");
    const healthyAfterRemove = makeHeicFile({ name: "after-remove.heic" });
    const controllerA = new AbortController();
    const controllerB = new AbortController();
    const thumbA = createComposerImageThumbnail(stuckA, { signal: controllerA.signal });
    const thumbB = createComposerImageThumbnail(stuckB, { signal: controllerB.signal });
    const stuckPrepA = prepareImageForAttachment(stuckA, 10 * 1024 * 1024, {
      signal: controllerA.signal,
    });
    const afterRemovePrep = prepareImageForAttachment(healthyAfterRemove, 10 * 1024 * 1024);

    await vi.advanceTimersByTimeAsync(2_000);
    controllerA.abort();
    controllerB.abort();
    await expect(stuckPrepA).resolves.toEqual({ ok: false, reason: "unreadable" });
    await expect(thumbA).resolves.toBeNull();
    await expect(thumbB).resolves.toBeNull();
    await expect(afterRemovePrep).resolves.toMatchObject({ ok: true, recompressed: true });

    // 3) Retrying the same HEIC File after cancellation or timeout is not poisoned by cache.
    const retryable = makeHeicFile({ name: "retry.heic" });
    const stalledOnce = Promise.withResolvers<unknown>();
    mocks.heicTo.mockImplementationOnce(() => stalledOnce.promise);
    const firstAttempt = prepareImageForAttachment(retryable, 10 * 1024 * 1024);
    await vi.advanceTimersByTimeAsync(IMAGE_ATTACHMENT_PREPARATION_TIMEOUT_MS);
    await expect(firstAttempt).resolves.toEqual({ ok: false, reason: "unreadable" });

    const secondAttempt = prepareImageForAttachment(retryable, 10 * 1024 * 1024);
    await expect(secondAttempt).resolves.toMatchObject({ ok: true, recompressed: true });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("aborts a stalled FileReader and bounds main-thread reads without leaking timers or bitmaps", async () => {
    vi.useFakeTimers();
    const abort = vi.fn();
    vi.stubGlobal(
      "FileReader",
      class extends EventTarget {
        result: string | null = null;
        error: unknown = null;
        abort = abort;
        readAsDataURL() {
          // Never emits load/error.
        }
      },
    );

    const stalledRead = readFileAsDataUrl(makeFile(128));
    const rejection = expect(stalledRead).rejects.toBeInstanceOf(ImageAttachmentTimeoutError);
    await vi.advanceTimersByTimeAsync(IMAGE_ATTACHMENT_PREPARATION_TIMEOUT_MS);
    await rejection;
    expect(abort).toHaveBeenCalledOnce();

    // Main-thread prepareImageForAttachment with a stalled createImageBitmap closes late bitmaps.
    const lateBitmapClose = vi.fn();
    const lateBitmap = Promise.withResolvers<{
      width: number;
      height: number;
      close: () => void;
    }>();
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn(() => lateBitmap.promise),
    );
    const stalledMain = prepareImageForAttachment(makeFile(128), 10 * 1024 * 1024, {
      resize: false,
      timeoutMs: 500,
    });
    await vi.advanceTimersByTimeAsync(500);
    await expect(stalledMain).resolves.toEqual({ ok: false, reason: "unreadable" });
    lateBitmap.resolve({ width: 100, height: 100, close: lateBitmapClose });
    await Promise.resolve();
    expect(lateBitmapClose).toHaveBeenCalledOnce();

    // Stalled HEIC metadata read and readComposerImageBytes both settle on timeout.
    const stalledHeic = makeStalledFile("cloud.heic", "image/heic");
    const heicPrep = prepareImageForAttachment(stalledHeic, 10 * 1024 * 1024, { timeoutMs: 500 });
    const bytesRead = readComposerImageBytes(makeStalledFile("cloud.png"));
    await vi.advanceTimersByTimeAsync(IMAGE_ATTACHMENT_PREPARATION_TIMEOUT_MS);
    await expect(heicPrep).resolves.toEqual({ ok: false, reason: "unreadable" });
    await expect(bytesRead).resolves.toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });
});
