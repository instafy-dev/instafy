import { isRecord } from "../utils/isRecord";

/**
 * The places a user message keeps the metadata its sender attached: the top
 * level while it is a local optimistic message (and for record-only sends),
 * and `prompt_metadata` once the controller stored a dispatched prompt.
 */
export function promptMetadataRecords(metadata: unknown): Record<string, unknown>[] {
  if (!isRecord(metadata)) return [];
  const records = [metadata];
  for (const key of ["prompt_metadata", "promptMetadata"]) {
    const nested = metadata[key];
    if (isRecord(nested)) records.push(nested);
  }
  return records;
}
