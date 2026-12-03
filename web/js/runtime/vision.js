// @ts-check
/**
 * Images for a model that reads them: an image file, a PDF page or an app's screenshot, made small enough to send.
 * An image costs thousands of tokens in every request it is in, so it is sent in one step only: the step after it
 * came (core/openai.js IMAGE_STEPS); later steps get its src in its place.
 *
 * @typedef {import("../core/protocol.js").ImageRef} ImageRef
 */

export const MAX_SIDE = 2000; // pixels on the long side
const MAX_PIXELS = 2_600_000; // about 3,300 tokens for most vision models
let ids = 0;

/**
 * An image ready for a model: decoded, made smaller if it is larger than MAX_SIDE or MAX_PIXELS, and base64.
 * @param {ArrayBuffer} bytes @param {string} mime @param {string} label what it is, for people and the model
 * @param {string} src where it came from ("plan.pdf#page=2", "photo.jpg")
 * @returns {Promise<ImageRef>}
 */
export async function makeImage(bytes, mime, label, src) {
  const blob = new Blob([bytes], { type: mime });
  const bitmap = await decode(blob, mime);
  const { width, height } = bitmap;
  if (!width || !height) throw new Error(`${label} has no pixels.`);
  const scale = Math.min(1, MAX_SIDE / Math.max(width, height), Math.sqrt(MAX_PIXELS / (width * height)));
  const keep = scale === 1 && /^image\/(png|jpeg|webp)$/.test(mime);
  let out = blob;
  let w = width;
  let h = height;
  if (!keep) {
    w = Math.max(1, Math.round(width * scale));
    h = Math.max(1, Math.round(height * scale));
    const canvas = new OffscreenCanvas(w, h);
    const context = /** @type {OffscreenCanvasRenderingContext2D} */ (canvas.getContext("2d"));
    if (mime !== "image/jpeg") { // transparency on white, as a page shows it
      context.fillStyle = "#fff";
      context.fillRect(0, 0, w, h);
    }
    context.drawImage(bitmap, 0, 0, w, h);
    out = await canvas.convertToBlob(mime === "image/jpeg" ? { type: "image/jpeg", quality: 0.9 } : { type: "image/png" });
  }
  if ("close" in bitmap) bitmap.close();
  return { id: `img${Date.now().toString(36)}${(ids++).toString(36)}`, label, src, mime: out.type,
    data: await base64(out), width: w, height: h };
}

/**
 * Whether an image shows nothing (an empty page): drawn small, all its pixels are near one colour.
 * @param {ArrayBuffer} bytes @param {string} mime
 */
export async function looksBlank(bytes, mime) {
  try {
    const bitmap = await createImageBitmap(new Blob([bytes], { type: mime }));
    const canvas = new OffscreenCanvas(48, 48);
    const context = /** @type {OffscreenCanvasRenderingContext2D} */ (canvas.getContext("2d"));
    context.fillStyle = "#fff";
    context.fillRect(0, 0, 48, 48);
    context.drawImage(bitmap, 0, 0, 48, 48);
    bitmap.close();
    const data = context.getImageData(0, 0, 48, 48).data;
    let low = 255;
    let high = 0;
    for (let i = 0; i < data.length; i += 4) {
      const value = (data[i] + data[i + 1] + data[i + 2]) / 3;
      low = Math.min(low, value);
      high = Math.max(high, value);
    }
    return high - low < 3;
  } catch {
    return false;
  }
}

/** @param {Blob} blob @param {string} mime @returns {Promise<ImageBitmap | HTMLImageElement>} */
async function decode(blob, mime) {
  if (mime !== "image/svg+xml") return createImageBitmap(blob);
  const url = URL.createObjectURL(blob); // an SVG is drawn by an <img> (createImageBitmap does not take one)
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    if (!image.naturalWidth) Object.assign(image, { width: 1200, height: 900 });
    return image;
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

/** @param {Blob} blob @returns {Promise<string>} */
function base64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ""));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

/** An image as a data: address (for <img> and the model). @param {ImageRef} image */
export function dataUrl(image) {
  return `data:${image.mime};base64,${image.data}`;
}
