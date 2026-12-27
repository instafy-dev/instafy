// Classic SPLAT is a headerless sequence of 32-byte records. The viewer accepts
// SPZ v3 with up to 1M points. Keep the same coordinates and units throughout.
const recordSize = 32;
const maxPoints = 1_000_000;
const maxBytes = 64 * 1024 * 1024;
const chunkBytes = 1024 * 1024;
const precision = 4096;

export class InvalidScan extends Error {}

async function visit(file: Blob, processRecord: (view: DataView, offset: number) => void, progress: (fraction: number) => void) {
  for (let offset = 0; offset < file.size; offset += chunkBytes) {
    const end = Math.min(file.size, offset + chunkBytes);
    const data = await file.slice(offset, end).arrayBuffer();
    if (data.byteLength !== end - offset) throw new InvalidScan("Couldn’t read this scan. Choose it again.");
    const view = new DataView(data);
    for (let i = 0; i < view.byteLength; i += recordSize) processRecord(view, i);
    progress(end / file.size);
  }
}

// Estimate squared color error from removing one point as opacity squared
// times projected area across three axes. Log bins have a fixed memory cost.
function weight(view: DataView, i: number) {
  const x = view.getFloat32(i + 12, true), y = view.getFloat32(i + 16, true), z = view.getFloat32(i + 20, true);
  const score = view.getUint8(i + 27) ** 2 * (x * y + x * z + y * z);
  return score === 0 ? 0 : Math.max(1, Math.min(4095, 2048 + Math.floor(32 * Math.log2(score))));
}

function validate(view: DataView, i: number) {
  for (let j = 0; j < 12; j += 4) {
    const position = view.getFloat32(i + j, true);
    const scale = view.getFloat32(i + j + 12, true);
    if (!Number.isFinite(position) || !Number.isFinite(scale) || scale <= 0) {
      throw new InvalidScan("Invalid SPLAT data. Choose a classic .splat export.");
    }
    if (position < -2048 || position > 2048 - 1 / precision) {
      throw new InvalidScan("This scan needs to be centered or rescaled before conversion.");
    }
  }
  if (view.getUint32(i + 28) === 0x80808080) throw new InvalidScan("Invalid SPLAT rotation. Choose another scan.");
}

// SPLAT stores a byte quaternion in WXYZ order. SPZ v3 omits the largest
// component, storing its XYZW index, then three sign + 9-bit magnitudes.
function rotation(view: DataView, i: number) {
  const q = [view.getUint8(i + 29) - 128, view.getUint8(i + 30) - 128,
    view.getUint8(i + 31) - 128, view.getUint8(i + 28) - 128];
  let largest = 0;
  for (let j = 1; j < q.length; j++) if (Math.abs(q[j]) > Math.abs(q[largest])) largest = j;
  const scale = 511 * Math.SQRT2 / Math.hypot(...q);
  let packed = largest;
  for (let j = 0; j < q.length; j++) {
    if (j === largest) continue;
    packed = (packed << 10) | (q[j] * q[largest] < 0 ? 512 : 0) | Math.round(Math.abs(q[j]) * scale);
  }
  return packed;
}

export async function prepareScan(file: File, progress: (percent: number) => void) {
  if (!file.size || file.size > maxBytes || file.size % recordSize) {
    throw new InvalidScan("Choose a classic .splat export up to 64 MB with complete 32-byte records.");
  }
  if (typeof CompressionStream !== "function") {
    throw new InvalidScan("This browser can’t compress scans. Choose an SPZ export up to 20 MB.");
  }
  // Two bounded passes avoid sorting or holding the entire source in memory.
  const bins = new Uint32Array(4096);
  await visit(file, (view, i) => {
    validate(view, i);
    bins[weight(view, i)]++;
  }, fraction => progress(Math.round(25 * fraction)));

  const count = Math.min(maxPoints, file.size / recordSize);
  if (bins[0] === file.size / recordSize) throw new InvalidScan("This scan is fully transparent. Choose another scan.");
  let threshold = bins.length - 1, needed = count;
  while (bins[threshold] < needed) needed -= bins[threshold--];
  const bytes = new Uint8Array(16 + count * 20);
  const out = new DataView(bytes.buffer);
  bytes.set([0x4e, 0x47, 0x53, 0x50, 3]); // NGSP v3, no spherical harmonics
  out.setUint32(8, count, true);
  bytes[13] = 12; // signed 24-bit positions, 12 fractional bits
  let index = 0, balance = 0;
  await visit(file, (view, i) => {
    const bin = weight(view, i);
    if (bin < threshold) return;
    if (bin === threshold) {
      // Spread ties across the input so scans ordered by position keep coverage.
      balance += needed;
      if (balance < bins[bin]) return;
      balance -= bins[bin];
    }
    const offset = 16 + 3 * index;
    for (let j = 0; j < 3; j++) {
      const pos = Math.round(view.getFloat32(i + j * 4, true) * precision);
      const start = 16 + index * 9 + j * 3;
      bytes[start] = pos;
      bytes[start + 1] = pos >> 8;
      bytes[start + 2] = pos >> 16;
      // Convert RGB to the SPZ DC coefficient range with SH_C0 = 1 / sqrt(4π).
      bytes[offset + count * 10 + j] = Math.round((view.getUint8(i + 24 + j) - 127.5) * 0.15 * Math.sqrt(4 * Math.PI) + 127.5);
      const logScale = Math.log(view.getFloat32(i + 12 + j * 4, true));
      bytes[offset + count * 13 + j] = Math.max(0, Math.min(255, Math.round((logScale + 10) * 16)));
    }
    bytes[16 + count * 9 + index] = view.getUint8(i + 27);
    out.setUint32(16 + count * 16 + index * 4, rotation(view, i), true);
    index++;
  }, fraction => progress(25 + Math.round(50 * fraction)));
  if (index !== count) throw new InvalidScan("The scan changed. Choose it again.");

  const gzip = new CompressionStream("gzip");
  const writer = gzip.writable.getWriter();
  const result = new Response(gzip.readable).blob();
  const [, , blob] = await Promise.all([writer.write(bytes), writer.close(), result]);
  return new File([blob], file.name.replace(/\.splat$/i, ".spz"), { type: "application/octet-stream" });
}
