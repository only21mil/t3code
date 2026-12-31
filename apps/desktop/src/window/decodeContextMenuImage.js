(async (base64, maxBytes) => {
  const source = Uint8Array.fromBase64(base64);
  const sourceText = new TextDecoder().decode(source.subarray(0, 8192));
  const isSvg = /<svg\b/i.test(sourceText);
  let bitmap;
  let imageUrl;
  try {
    if (isSvg) {
      const image = new Image();
      imageUrl = URL.createObjectURL(new Blob([source], { type: "image/svg+xml" }));
      image.src = imageUrl;
      await image.decode();
      if (image.naturalWidth <= 0 || image.naturalHeight <= 0) {
        throw new Error("Image could not be decoded");
      }
      bitmap = image;
    } else {
      bitmap = await createImageBitmap(new Blob([source]));
    }
    if (bitmap.width <= 0 || bitmap.height <= 0 || bitmap.width * bitmap.height > maxBytes / 4) {
      throw new Error("Image dimensions exceed the size limit");
    }
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Image could not be decoded");
    context.drawImage(bitmap, 0, 0);
    const output = await canvas.convertToBlob({ type: "image/png" });
    if (output.size > maxBytes) throw new Error("PNG exceeded the size limit");
    return await output.arrayBuffer();
  } finally {
    if (bitmap && "close" in bitmap) bitmap.close();
    if (imageUrl) URL.revokeObjectURL(imageUrl);
  }
})("__base64__", __maxBytes__);
