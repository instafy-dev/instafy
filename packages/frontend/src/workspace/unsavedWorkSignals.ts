/**
 * Recovery refs a finished turn reported. The runtime records them on its
 * `origin/apply` and `origin/refresh` artifacts when it kept work aside; no
 * controller event exists for ref creation, so this is how the unsaved-work
 * list learns it should refresh.
 */

import { isRecord } from "../utils/isRecord";

const RECOVERY_ARTIFACT_KINDS = new Set(["origin/apply", "origin/refresh"]);

function readRef(value: unknown): string | null {
  if (typeof value === "string") {
    return value.trim() || null;
  }
  if (isRecord(value)) {
    for (const key of ["reference", "ref"]) {
      const candidate = value[key];
      if (typeof candidate === "string" && candidate.trim()) {
        return candidate.trim();
      }
    }
  }
  return null;
}

export function extractRecoveryRefsFromMetadata(
  metadata: Record<string, unknown> | null | undefined,
): string[] {
  const artifacts = metadata?.["artifacts"];
  if (!Array.isArray(artifacts)) {
    return [];
  }
  const refs = new Set<string>();
  for (const artifact of artifacts) {
    if (!isRecord(artifact) || typeof artifact.kind !== "string" || !RECOVERY_ARTIFACT_KINDS.has(artifact.kind)) {
      continue;
    }
    const artifactMetadata = isRecord(artifact.metadata) ? artifact.metadata : null;
    if (!artifactMetadata) {
      continue;
    }
    const single = readRef(artifactMetadata.recoveryRef ?? artifactMetadata.recovery_ref);
    if (single) {
      refs.add(single);
    }
    const many = artifactMetadata.recoveryRefs ?? artifactMetadata.recovery_refs;
    if (Array.isArray(many)) {
      for (const item of many) {
        const ref = readRef(item);
        if (ref) {
          refs.add(ref);
        }
      }
    }
  }
  return Array.from(refs);
}

/** Every recovery ref or confirmed backup revision reported by these messages, sorted, for change detection. */
export function collectRecoveryRefs(
  messages: ReadonlyArray<{ metadata?: Record<string, unknown> | null }>,
): string[] {
  const refs = new Set<string>();
  for (const message of messages) {
    const backup = failedTurnBackup(message.metadata);
    if (backup) refs.add(backup.rev);
    for (const ref of extractRecoveryRefsFromMetadata(message.metadata ?? null)) {
      refs.add(ref);
    }
  }
  return Array.from(refs).sort();
}

export interface FailedTurnBackup {
  projectId: string;
  originId: string;
  rev: string;
}

/** An index into the authorized recovery list, never a source of paths or write targets. */
export function failedTurnBackup(metadata: Record<string, unknown> | null | undefined): FailedTurnBackup | null {
  if (metadata?.source !== "agent" || metadata.outcome !== "failed" || !Array.isArray(metadata.artifacts)) {
    return null;
  }
  for (const artifact of metadata.artifacts) {
    if (!isRecord(artifact) || artifact.kind !== "workspace/unsaved") continue;
    const { projectId, originId, rev } = artifact;
    if (typeof projectId === "string" && projectId.trim() && typeof originId === "string" && originId.trim() &&
        typeof rev === "string" && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(rev)) {
      return { projectId, originId, rev };
    }
  }
  return null;
}
