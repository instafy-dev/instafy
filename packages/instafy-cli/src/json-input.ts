export async function readStdinBytes(maxBytes: number, label: string): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const value of process.stdin) {
    const chunk = typeof value === "string" ? Buffer.from(value) : value as Buffer;
    length += chunk.length;
    if (length > maxBytes) throw new Error(`${label} must be ${maxBytes} bytes or smaller.`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export function parseJson(bytes: Buffer, label: string): unknown {
  try { return JSON.parse(bytes.toString("utf8")); } catch { throw new Error(`${label} must contain valid JSON.`); }
}

export function jsonObject(value: unknown, fields: string[], label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} must be an object.`);
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some((key) => !fields.includes(key))) throw new Error(`${label} contains an unsupported field.`);
  return record;
}
