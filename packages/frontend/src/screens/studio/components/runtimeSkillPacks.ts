import type { ControllerRuntimeSkillPack, ControllerRuntimeStatusEntry } from "../../../services/runtimeController/runtimes";

// Skills and Connect should describe the same machine. If one is selected,
// another machine's packs say nothing about what this space can run.
export function runtimeSkillPacks(
  statuses: readonly ControllerRuntimeStatusEntry[],
  effectiveRuntimeId: string | null,
): readonly ControllerRuntimeSkillPack[] {
  return statuses.find(entry =>
    effectiveRuntimeId ? entry.runtimeId === effectiveRuntimeId : entry.isPreferred,
  )?.skillPacks ?? [];
}

/** The line the runtime writes into the copy of a skill pack it keeps in a space (runtime_pack_files.rs). */
const RUNTIME_MANAGED_SKILL_MARKER = "<!-- instafy:managed-skill sha256:";
const RUNTIME_MANAGED_SKILL_MARKER_END = " -->\n";

/**
 * Whether `content` is a skill pack's `SKILL.md` as the runtime wrote it into the space and nobody changed since: its
 * marker line names the sha256 of the file without that line (`has_intact_skill_marker` in runtime_pack_files.rs).
 * The runtime rewrites only such a copy, every turn, and never saves it. A copy someone edited is left alone and saved
 * with the space, so it is the space's own skill. Without WebCrypto (an insecure context) the marker line alone
 * counts.
 */
export async function isRuntimeManagedSkill(content: string): Promise<boolean> {
  let offset = 0;
  for (const line of content.split(/(?<=\n)/)) {
    if (line.startsWith(RUNTIME_MANAGED_SKILL_MARKER)) {
      if (!line.endsWith(RUNTIME_MANAGED_SKILL_MARKER_END)) return false;
      const hash = line.slice(RUNTIME_MANAGED_SKILL_MARKER.length, -RUNTIME_MANAGED_SKILL_MARKER_END.length);
      const subtle = globalThis.crypto?.subtle;
      if (!subtle) return true;
      const unmarked = content.slice(0, offset) + content.slice(offset + line.length);
      try {
        const digest = await subtle.digest("SHA-256", new TextEncoder().encode(unmarked));
        return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("") === hash;
      } catch (_error) {
        return true;
      }
    }
    offset += line.length;
  }
  return false;
}

/**
 * The pack's own skill inside the runtime's copy: the runtime puts its note and marker line right after the
 * frontmatter (or at the top), so the title and summary come from what follows them.
 */
export function withoutRuntimeNote(content: string): string {
  const marker = content.indexOf(RUNTIME_MANAGED_SKILL_MARKER);
  const lineEnd = marker >= 0 ? content.indexOf("\n", marker) : -1;
  if (lineEnd < 0) return content;
  let frontmatterEnd = 0;
  if (content.startsWith("---\n")) {
    let offset = 4;
    for (const line of content.slice(4).split(/(?<=\n)/)) {
      offset += line.length;
      if (line.trimEnd() === "---") {
        frontmatterEnd = offset;
        break;
      }
    }
  }
  return frontmatterEnd > 0 && frontmatterEnd <= marker
    ? content.slice(0, frontmatterEnd) + content.slice(lineEnd + 1)
    : content.slice(lineEnd + 1);
}
