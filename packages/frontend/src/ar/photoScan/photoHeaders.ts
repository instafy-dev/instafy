// Check the compressed raster before handing it to the browser. A small file
// can still request a very large decoded image. Never infer a codec by name.
const unsupported = "Choose a still JPEG, PNG or WebP photo. Export other formats as JPEG.";
const maxBytes = 16 * 1024 * 1024;
const maxPixels = 25_000_000;

export function checkPhotoSize(size: number) {
  if (!size || size > maxBytes) throw new Error("Choose a photo up to 16 MiB.");
}

function jpeg(data: DataView) {
  // Skip length-prefixed segments, including EXIF. The browser handles
  // orientation when it decodes the complete image.
  let offset = 2;
  while (offset + 4 <= data.byteLength && data.getUint8(offset++) === 0xff) {
    while (offset < data.byteLength && data.getUint8(offset) === 0xff) offset++;
    if (offset + 3 > data.byteLength) break;
    const marker = data.getUint8(offset++);
    const length = data.getUint16(offset);
    if (length < 2 || offset + length > data.byteLength || marker === 0xda || marker === 0xd9) break;
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4) {
      if (marker > 0xc2 || length < 8) break;
      return { type: "image/jpeg", width: data.getUint16(offset + 5), height: data.getUint16(offset + 3) };
    }
    offset += length;
  }
}

function png(data: DataView) {
  if (data.getUint32(8) !== 13 || data.getUint32(12) !== 0x49484452) return; // IHDR
  for (let offset = 33; offset + 12 <= data.byteLength; offset += 12 + data.getUint32(offset)) {
    const chunk = data.getUint32(offset + 4);
    if (chunk === 0x6163544c) return; // acTL, animated PNG
    if (chunk === 0x49444154) { // IDAT
      return { type: "image/png", width: data.getUint32(16), height: data.getUint32(20) };
    }
  }
}

function webp(data: DataView) {
  // Both the optional extended canvas and the actual frame must agree.
  let canvas;
  for (let offset = 12; offset + 8 <= data.byteLength;) {
    const chunk = data.getUint32(offset);
    const size = data.getUint32(offset + 4, true);
    const start = offset + 8;
    if (start + size > data.byteLength) return;
    if (chunk === 0x56503858) { // VP8X
      if (offset !== 12 || size !== 10 || (data.getUint8(start) & 2)) return;
      // VP8X stores each dimension minus one as a little-endian 24-bit value.
      const dimension = (at: number) => 1 + data.getUint16(at, true) + (data.getUint8(at + 2) << 16);
      canvas = { width: dimension(start + 4), height: dimension(start + 7) };
    }
    let frame;
    if (chunk === 0x56503820 && size >= 10) { // VP8
      frame = { width: data.getUint16(start + 6, true) & 0x3fff, height: data.getUint16(start + 8, true) & 0x3fff };
    }
    if (chunk === 0x5650384c && size >= 5) { // VP8L
      const dimensions = data.getUint32(start + 1, true);
      frame = { width: (dimensions & 0x3fff) + 1, height: ((dimensions >>> 14) & 0x3fff) + 1 };
    }
    if (frame) {
      if (canvas && (canvas.width !== frame.width || canvas.height !== frame.height)) return;
      return { type: "image/webp", ...frame };
    }
    offset = start + size + size % 2;
  }
}

export function photoHeader(bytes: ArrayBuffer) {
  checkPhotoSize(bytes.byteLength);
  if (bytes.byteLength < 16) throw new Error(unsupported);
  const data = new DataView(bytes);
  let header;
  if (data.getUint16(0) === 0xffd8) header = jpeg(data);
  if (data.getUint32(0) === 0x89504e47 && data.getUint32(4) === 0x0d0a1a0a) header = png(data);
  if (data.getUint32(0) === 0x52494646 && data.getUint32(8) === 0x57454250) header = webp(data);
  if (!header || !header.width || !header.height) throw new Error(unsupported);
  if (header.width * header.height > maxPixels || Math.max(header.width, header.height) > 8192) {
    throw new Error("Reduce the photo to 25 megapixels or less, up to 8192 pixels per side.");
  }
  return header;
}
