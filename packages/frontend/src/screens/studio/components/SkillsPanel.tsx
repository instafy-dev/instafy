import { useActiveWorkspaceVersioning } from "../../../workspace/useActiveWorkspaceVersioning";
import { useWorkspaceAvailability } from "../../../workspace/WorkspaceAvailabilityProvider";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Text } from "../../../components/Text";
import { humanizeSkillName } from "../../../conversations/skillCommands";
import { useConversation } from "../../../conversations/useConversation";
import { useProject } from "../../../projects/useProject";
import { useRuntime } from "../../../runtime/useRuntime";
import { controllerClient } from "../../../sdk/instafy";
import type { ControllerRuntimeStatusEntry } from "../../../services/runtimeController/runtimes";
import { useStudioGuardedNavigation } from "../../../navigation/StudioDraftNavigationGuard";
import { useStatus } from "../../../status/useStatus";
import { useWorkspaceTabs } from "../../../workspace/WorkspaceTabsProvider";
import { InstalledSkillsSection } from "./InstalledSkillsSection";
import { describeProjectMemoryBootstrapResult } from "./projectMemoryBootstrapStatus";
import { SkillsImportModal } from "./SkillsImportModal";
import { SettingsShell } from "./SettingsShell";
import { requestConnectTools } from "./connectToolRequest";
import { useSkillsImportFlow } from "./useSkillsImportFlow";
import { skillSetupProgress } from "./skillSetupProgress";
import { isVersionedFilesMode, LEGACY_FILES_VERSIONING, type FilesVersioning } from "./filesVersioning";
import { skillsWorkspaceReads, toggleSkillAsVersion, uninstallSkillAsVersion } from "./skillsWorkspaceWrites";

const SKILLS_ROOT_PATH = ".agents/skills";
const SKILL_FILE_NAME = "SKILL.md";
const DISABLED_SKILL_FILE_NAME = "SKILL.disabled.md";
const INSTAFY_COMPAT_MARKER = "<!-- instafy-compat -->";
/** The line the runtime writes into the copy of a skill pack it keeps in a space (runtime_pack_files.rs). */
const RUNTIME_MANAGED_SKILL_MARKER = "<!-- instafy:managed-skill sha256:";
const RUNTIME_MANAGED_SKILL_MARKER_END = " -->\n";

type SkillStatus = "enabled" | "disabled";

type SkillDocumentDetails = {
  frontmatterName: string | null;
  frontmatterDescription: string | null;
  headingTitle: string | null;
  summaryParagraph: string | null;
  firstImageSource: string | null;
};

type SkillItem = {
  id: string;
  slug: string;
  title: string;
  description: string | null;
  iconUrl: string | null;
  status: SkillStatus;
  directoryPath: string;
  filePath: string;
  enabledPath: string;
  disabledPath: string;
  /** The runtime's own copy of a skill pack it installs (rewritten every turn, never saved). */
  managedByRuntime?: boolean;
};

/** A skill pack installed with the space's runtime: listed, but managed by the runtime. */
export type IncludedSkillItem = {
  id: string;
  slug: string;
  title: string;
  description: string | null;
  version: string | null;
};

/**
 * The skill packs the space's runtime gives it, beside the space's own skills.
 * The status entry of the runtime that runs the space names them
 * (`skillPacks`), so they show although their files are never saved with the
 * space; the runtime's unchanged copy in a workspace listing (legacy reads)
 * counts as the same pack. A space's own copy of a pack (an import, or the
 * runtime's copy once someone edited it) is a skill of the space and wins.
 * Exported for tests.
 */
export function includedSkillPacks(params: {
  runtimeStatuses: readonly ControllerRuntimeStatusEntry[];
  effectiveRuntimeId: string | null;
  workspaceSkills: readonly SkillItem[];
}): IncludedSkillItem[] {
  const { runtimeStatuses, effectiveRuntimeId, workspaceSkills } = params;
  // the runtime that runs the space's turns gives it its packs (none when it names none, such as an older runtime);
  // only before one is chosen does the preferred runtime, or the first that names packs, stand in
  const effective = effectiveRuntimeId
    ? runtimeStatuses.find((entry) => entry.runtimeId === effectiveRuntimeId)
    : undefined;
  const withPacks = runtimeStatuses.filter((entry) => (entry.skillPacks?.length ?? 0) > 0);
  const source = effective ?? withPacks.find((entry) => entry.isPreferred) ?? withPacks[0] ?? null;
  const ownSlugs = new Set(workspaceSkills.filter((skill) => !skill.managedByRuntime).map((skill) => skill.slug));
  const included = new Map<string, IncludedSkillItem>();
  for (const pack of source?.skillPacks ?? []) {
    if (ownSlugs.has(pack.name)) continue;
    included.set(pack.name, {
      id: `runtime-pack:${pack.name}`,
      slug: pack.name,
      title: pack.title ?? humanizeSkillName(pack.name),
      description: pack.summary,
      version: pack.version,
    });
  }
  for (const skill of workspaceSkills) {
    if (!skill.managedByRuntime || included.has(skill.slug)) continue;
    included.set(skill.slug, {
      id: `runtime-pack:${skill.slug}`,
      slug: skill.slug,
      title: skill.title,
      description: skill.description,
      version: null,
    });
  }
  return [...included.values()].sort((a, b) => a.title.localeCompare(b.title));
}

/**
 * Whether `content` is a skill pack's `SKILL.md` as the runtime wrote it into the space and nobody changed since: its
 * marker line names the sha256 of the file without that line (`has_intact_skill_marker` in runtime_pack_files.rs).
 * The runtime rewrites only such a copy, every turn, and never saves it. A copy someone edited is left alone and saved
 * with the space, so it is the space's own skill. Without WebCrypto (an insecure context) the marker line alone
 * counts. Exported for tests.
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
function withoutRuntimeNote(content: string): string {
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

function stripWrappingQuotes(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length < 2) {
    return trimmed;
  }
  if (
    (trimmed.startsWith("\"") && trimmed.endsWith("\"")) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function normalizeWorkspacePath(value: string): string {
  const segments = value.replace(/\\+/g, "/").split("/");
  const normalizedSegments: string[] = [];
  for (const segment of segments) {
    if (!segment || segment === ".") {
      continue;
    }
    if (segment === "..") {
      if (normalizedSegments.length > 0) {
        normalizedSegments.pop();
      }
      continue;
    }
    normalizedSegments.push(segment);
  }
  return normalizedSegments.join("/");
}

function getWorkspaceParentPath(value: string): string {
  const normalized = normalizeWorkspacePath(value);
  if (!normalized) {
    return "";
  }
  const separatorIndex = normalized.lastIndexOf("/");
  if (separatorIndex <= 0) {
    return "";
  }
  return normalized.slice(0, separatorIndex);
}

function parseMarkdownImageTarget(rawTarget: string): string | null {
  const trimmed = rawTarget.trim();
  if (!trimmed) {
    return null;
  }

  if (trimmed.startsWith("<")) {
    const closingIndex = trimmed.indexOf(">");
    if (closingIndex > 1) {
      const enclosed = trimmed.slice(1, closingIndex).trim();
      return enclosed || null;
    }
  }

  const withoutTitle = trimmed
    .replace(/\s+(?:"[^"]*"|'[^']*'|\([^)]*\))\s*$/, "")
    .trim();
  return withoutTitle || null;
}

function extractFirstMarkdownImageSource(markdown: string): string | null {
  const normalized = markdown.replace(/\r\n/g, "\n");
  let inCodeFence = false;

  for (const rawLine of normalized.split("\n")) {
    const trimmedLine = rawLine.trim();
    if (trimmedLine.startsWith("```")) {
      inCodeFence = !inCodeFence;
      continue;
    }
    if (inCodeFence) {
      continue;
    }

    let cursor = 0;
    while (cursor < rawLine.length) {
      const imageStart = rawLine.indexOf("![", cursor);
      if (imageStart < 0) {
        break;
      }
      const altEnd = rawLine.indexOf("]", imageStart + 2);
      if (altEnd < 0 || rawLine.charAt(altEnd + 1) !== "(") {
        cursor = imageStart + 2;
        continue;
      }

      let depth = 0;
      let index = altEnd + 2;
      let found = false;

      while (index < rawLine.length) {
        const char = rawLine.charAt(index);
        if (char === "\\") {
          index += 2;
          continue;
        }
        if (char === "(") {
          depth += 1;
          index += 1;
          continue;
        }
        if (char === ")") {
          if (depth === 0) {
            const candidate = parseMarkdownImageTarget(
              rawLine.slice(altEnd + 2, index),
            );
            if (candidate) {
              return candidate;
            }
            found = true;
            break;
          }
          depth -= 1;
        }
        index += 1;
      }

      cursor = found ? index + 1 : imageStart + 2;
    }
  }

  return null;
}

function isExternalImageSource(value: string): boolean {
  return /^(?:https?:|data:|blob:)/i.test(value.trim());
}

function resolveSkillImagePath(skillFilePath: string, imageSource: string): string | null {
  const source = imageSource.trim();
  if (!source || source.startsWith("#")) {
    return null;
  }
  if (isExternalImageSource(source)) {
    return source;
  }

  const sourcePathOnly = source.split(/[?#]/, 1)[0]?.trim() ?? "";
  if (!sourcePathOnly) {
    return null;
  }

  const normalizedSource = sourcePathOnly.replace(/^\/+/, "");
  const parentPath = getWorkspaceParentPath(skillFilePath);
  const combined = source.startsWith("/")
    ? normalizedSource
    : parentPath
      ? `${parentPath}/${normalizedSource}`
      : normalizedSource;

  const normalizedPath = normalizeWorkspacePath(combined);
  return normalizedPath || null;
}

function stripInstafyCompatibilitySection(markdown: string): string {
  const lines = markdown.split("\n");
  const output: string[] = [];
  let skippingCompatibilitySection = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.length === 0 && !skippingCompatibilitySection) {
      output.push(rawLine);
      continue;
    }

    if (line.toLowerCase() === INSTAFY_COMPAT_MARKER) {
      continue;
    }

    const headingMatch = line.match(/^#{1,6}\s+(.+)$/);
    if (headingMatch) {
      const headingText = headingMatch[1]?.trim().toLowerCase() ?? "";
      if (headingText === "instafy compatibility") {
        skippingCompatibilitySection = true;
        continue;
      }
      if (skippingCompatibilitySection) {
        skippingCompatibilitySection = false;
      }
    }

    if (skippingCompatibilitySection) {
      continue;
    }

    output.push(rawLine);
  }

  return output.join("\n");
}

function parseSkillDocumentDetails(markdown: string): SkillDocumentDetails {
  const normalized = markdown.replace(/\r\n/g, "\n");
  let body = normalized;
  let frontmatterName: string | null = null;
  let frontmatterDescription: string | null = null;

  if (normalized.startsWith("---\n")) {
    const frontmatterEnd = normalized.indexOf("\n---\n", 4);
    if (frontmatterEnd >= 0) {
      const frontmatter = normalized.slice(4, frontmatterEnd);
      body = normalized.slice(frontmatterEnd + 5);
      for (const rawLine of frontmatter.split("\n")) {
        const line = rawLine.trim();
        if (!line) {
          continue;
        }
        const match = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.+)$/);
        if (!match) {
          continue;
        }
        const key = match[1].trim().toLowerCase();
        const value = stripWrappingQuotes(match[2] ?? "");
        if (!value) {
          continue;
        }
        if (key === "name" && !frontmatterName) {
          frontmatterName = value;
        } else if (key === "description" && !frontmatterDescription) {
          frontmatterDescription = value;
        }
      }
    }
  }

  body = stripInstafyCompatibilitySection(body);

  const normalizeInlineText = (value: string): string => {
    return value
      .replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1")
      .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
      .replace(/`([^`]+)`/g, "$1")
      .replace(/\*\*([^*]+)\*\*/g, "$1")
      .replace(/__([^_]+)__/g, "$1")
      .replace(/\*([^*]+)\*/g, "$1")
      .replace(/_([^_]+)_/g, "$1")
      .replace(/\s+/g, " ")
      .trim();
  };

  const truncateSummary = (value: string, maxLength = 150): string => {
    if (value.length <= maxLength) {
      return value;
    }
    const boundary = value.lastIndexOf(" ", maxLength - 1);
    const clipped = boundary >= 48 ? value.slice(0, boundary) : value.slice(0, maxLength - 1);
    return `${clipped.trimEnd()}…`;
  };

  const isMetadataOnlyLine = (value: string): boolean => {
    const match = value.match(/^([A-Za-z][A-Za-z0-9 _-]{0,40}):\s*(.+)$/);
    if (!match) {
      return false;
    }
    const rhs = (match[2] ?? "").trim();
    if (!rhs) {
      return true;
    }
    if (/^(yes|no|true|false|on|off|none|null|n\/a)$/i.test(rhs)) {
      return true;
    }
    if (rhs.split(/\s+/).length <= 2 && rhs.length <= 24) {
      return true;
    }
    if (/^[A-Za-z0-9._/-]{1,24}$/.test(rhs)) {
      return true;
    }
    return false;
  };

  const isInlineSkillMetadataLine = (value: string): boolean => {
    return /^(name|description|version|author|source|homepage|repository|license)\s*:/i.test(
      value,
    );
  };

  let headingTitle: string | null = null;
  let summaryParagraph: string | null = null;
  let inCodeFence = false;
  let parsingParagraph = false;
  const paragraphLines: string[] = [];
  let seenPrimaryHeading = false;

  for (const rawLine of body.split("\n")) {
    const line = rawLine.trim();

    if (line.startsWith("```")) {
      inCodeFence = !inCodeFence;
      continue;
    }
    if (inCodeFence) {
      continue;
    }

    if (!headingTitle && /^#{1,6}\s+/.test(line)) {
      const heading = normalizeInlineText(line.replace(/^#{1,6}\s+/, ""));
      headingTitle = heading.length > 0 ? heading : null;
      seenPrimaryHeading = headingTitle !== null;
      continue;
    }

    if (!summaryParagraph) {
      if (line.length === 0) {
        if (parsingParagraph && paragraphLines.length > 0) {
          const summaryCandidate = normalizeInlineText(paragraphLines.join(" "));
          if (summaryCandidate.length > 0) {
            summaryParagraph = truncateSummary(summaryCandidate);
            break;
          }
          paragraphLines.length = 0;
          parsingParagraph = false;
        } else {
          parsingParagraph = false;
        }
        continue;
      }

      if (/^#{1,6}\s+/.test(line) || line === "---") {
        if (!headingTitle) {
          const heading = normalizeInlineText(line.replace(/^#{1,6}\s+/, ""));
          headingTitle = heading.length > 0 ? heading : null;
          seenPrimaryHeading = headingTitle !== null;
        }
        if (parsingParagraph && paragraphLines.length > 0) {
          const summaryCandidate = normalizeInlineText(paragraphLines.join(" "));
          if (summaryCandidate.length > 0) {
            summaryParagraph = truncateSummary(summaryCandidate);
            break;
          }
        }
        paragraphLines.length = 0;
        parsingParagraph = false;
        continue;
      }

      if (
        seenPrimaryHeading &&
        /^(?:[-*+]\s+|\d+[.)]\s+|>\s+|\|)/.test(line)
      ) {
        continue;
      }
      if (/^<!--.*-->$/.test(line)) {
        continue;
      }
      if (isInlineSkillMetadataLine(line)) {
        continue;
      }
      if (seenPrimaryHeading && isMetadataOnlyLine(line)) {
        continue;
      }

      parsingParagraph = true;
      paragraphLines.push(line);
    }
  }

  if (!summaryParagraph && paragraphLines.length > 0) {
    const summaryCandidate = normalizeInlineText(paragraphLines.join(" "));
    if (summaryCandidate.length > 0) {
      summaryParagraph = truncateSummary(summaryCandidate);
    }
  }

  return {
    frontmatterName,
    frontmatterDescription,
    headingTitle,
    summaryParagraph,
    firstImageSource: extractFirstMarkdownImageSource(body),
  };
}

export function SkillsPanel() {
  const { activeProjectId } = useProject();
  const { issue: workspaceIssue, reportFailure, recoveryVersion } = useWorkspaceAvailability();
  const { effectiveRuntimeId, runtimeStatuses } = useRuntime();
  const { showStatus } = useStatus();
  // On the stateless gateway and Desktop origins, reads and writes use the
  // pinned default origin and every change is one version; legacy keeps
  // today's runtime-first reads and separate writes. The active hook never
  // pairs this project with the previous project's origin after a switch.
  const versioningState = useActiveWorkspaceVersioning();
  const filesVersioning = useMemo<FilesVersioning>(
    () => ({ mode: versioningState.mode, originId: versioningState.originId }),
    [versioningState.mode, versioningState.originId],
  );
  const versioned = isVersionedFilesMode(filesVersioning);
  // Legacy reads ignore the origin, so they keep one identity when the origin
  // summary arrives and today's requests are not sent a second time.
  const readsVersioning = versioned ? filesVersioning : LEGACY_FILES_VERSIONING;
  const workspaceReads = useMemo(
    () => skillsWorkspaceReads(readsVersioning, versioned, effectiveRuntimeId ?? null),
    [effectiveRuntimeId, readsVersioning, versioned],
  );
  const { activeConversationId, assistantEnabled, onSubmit, isAssistantTyping, isAssistantDispatching, messages } =
    useConversation();
  const setupLabel = isAssistantTyping || isAssistantDispatching ? skillSetupProgress(messages) : null;
  const { openPanelTab, requestUrlPush } = useWorkspaceTabs();
  const guardNavigation = useStudioGuardedNavigation();

  const [skills, setSkills] = useState<SkillItem[]>([]);
  const skillsScope = JSON.stringify([activeProjectId, readsVersioning, effectiveRuntimeId]);
  const [loadedSkillsScope, setLoadedSkillsScope] = useState<string | null>(null);
  const visibleSkills = useMemo(
    () => (loadedSkillsScope === skillsScope ? skills : []),
    [loadedSkillsScope, skills, skillsScope],
  );
  const ownSkills = useMemo(() => visibleSkills.filter((skill) => !skill.managedByRuntime), [visibleSkills]);
  const includedSkills = useMemo(
    () => includedSkillPacks({ runtimeStatuses: runtimeStatuses ?? [], effectiveRuntimeId: effectiveRuntimeId ?? null, workspaceSkills: visibleSkills }),
    [effectiveRuntimeId, runtimeStatuses, visibleSkills],
  );
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [bootstrapPending, setBootstrapPending] = useState(false);
  const [togglePendingSkillId, setTogglePendingSkillId] = useState<string | null>(null);
  const [uninstallPendingSkillId, setUninstallPendingSkillId] = useState<string | null>(null);
  const [brokenSkillIcons, setBrokenSkillIcons] = useState<Record<string, true>>({});

  const loadVersionRef = useRef(0);

  const loadSkillFromDirectory = useCallback(
    async (projectId: string, directoryPath: string, directoryName: string): Promise<SkillItem | null> => {
      const directoryEntries = await workspaceReads.list(projectId, directoryPath);

      if (!directoryEntries) {
        throw new Error(`Couldn’t read the ${directoryName} skill.`);
      }

      const enabledEntry = directoryEntries.find(
        (entry) => entry.kind === "file" && entry.name.toLowerCase() === SKILL_FILE_NAME.toLowerCase(),
      );
      const disabledEntry = directoryEntries.find(
        (entry) =>
          entry.kind === "file" && entry.name.toLowerCase() === DISABLED_SKILL_FILE_NAME.toLowerCase(),
      );

      const status: SkillStatus | null = enabledEntry ? "enabled" : disabledEntry ? "disabled" : null;
      if (!status) {
        return null;
      }

      const enabledPath = `${directoryPath}/${SKILL_FILE_NAME}`;
      const disabledPath = `${directoryPath}/${DISABLED_SKILL_FILE_NAME}`;
      const filePath = status === "enabled" ? enabledPath : disabledPath;

      const content = await workspaceReads.readText(projectId, filePath);
      if (content === null) throw new Error(`Couldn’t read the ${directoryName} skill.`);
      const managedByRuntime = await isRuntimeManagedSkill(content);
      const parsed = parseSkillDocumentDetails(managedByRuntime ? withoutRuntimeNote(content) : content);
      const title = parsed.headingTitle ?? parsed.frontmatterName ?? humanizeSkillName(directoryName);
      const description = parsed.summaryParagraph ?? parsed.frontmatterDescription ?? null;
      const imageSource = parsed.firstImageSource;
      const resolvedImagePath =
        imageSource != null ? resolveSkillImagePath(filePath, imageSource) : null;

      let iconUrl: string | null = null;
      if (resolvedImagePath) {
        if (isExternalImageSource(resolvedImagePath)) {
          iconUrl = resolvedImagePath;
        } else {
          iconUrl = await workspaceReads.rawUrl(projectId, resolvedImagePath);
        }
      }

      return {
        id: directoryPath,
        slug: directoryName,
        title,
        description,
        iconUrl,
        status,
        managedByRuntime,
        directoryPath,
        filePath,
        enabledPath,
        disabledPath,
      };
    },
    [workspaceReads],
  );

  const loadSkills = useCallback(async (preserveError = false) => {
    const projectId = activeProjectId?.trim() ?? "";
    if (!projectId) {
      setSkills([]);
      setError(null);
      setLoading(false);
      return;
    }

    const currentVersion = loadVersionRef.current + 1;
    loadVersionRef.current = currentVersion;
    setLoading(true);
    if (!preserveError) setError(null);

    try {
      const rootEntries = await workspaceReads.list(projectId, SKILLS_ROOT_PATH);

      if (rootEntries === null) {
        throw new Error("Unable to list skills from workspace.");
      }

      const skillDirectories = rootEntries
        .filter((entry) => entry.kind === "directory")
        .sort((a, b) => a.name.localeCompare(b.name));

      const loadedSkills = await Promise.all(
        skillDirectories.map((directory) =>
          loadSkillFromDirectory(projectId, directory.path, directory.name),
        ),
      );

      if (loadVersionRef.current !== currentVersion) {
        return;
      }

      const nextSkills = loadedSkills
        .filter((item): item is SkillItem => Boolean(item))
        .sort((a, b) => {
          if (a.status === b.status) {
            return a.title.localeCompare(b.title);
          }
          return a.status === "enabled" ? -1 : 1;
        });

      setSkills(nextSkills);
      setLoadedSkillsScope(skillsScope);
      setError(null);
    } catch (loadError) {
      if (loadVersionRef.current !== currentVersion) {
        return;
      }
      const message =
        loadError instanceof Error ? loadError.message : "Failed to load skills.";
      setError(message);
      reportFailure();
    } finally {
      if (loadVersionRef.current === currentVersion) {
        setLoading(false);
      }
    }
  }, [activeProjectId, loadSkillFromDirectory, workspaceReads, reportFailure, skillsScope]);

  useEffect(() => {
    void loadSkills();
    return () => { loadVersionRef.current += 1; };
  }, [loadSkills]);

  const previousRecoveryVersion = useRef(recoveryVersion);
  useEffect(() => {
    const recovered = recoveryVersion > previousRecoveryVersion.current;
    previousRecoveryVersion.current = recoveryVersion;
    if (recovered) void loadSkills(true);
  }, [recoveryVersion, loadSkills]);

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }
    const handleWorkspaceCommit = (event: Event) => {
      const detail =
        event instanceof CustomEvent && event.detail && typeof event.detail === "object"
          ? (event.detail as { projectId?: string })
          : {};
      const committedProjectId = detail.projectId?.trim();
      const activeId = activeProjectId?.trim() ?? "";
      if (committedProjectId && activeId && committedProjectId !== activeId) {
        return;
      }
      void loadSkills();
    };
    window.addEventListener(
      "instafy:workspace-commit",
      handleWorkspaceCommit as EventListener,
    );
    return () => {
      window.removeEventListener(
        "instafy:workspace-commit",
        handleWorkspaceCommit as EventListener,
      );
    };
  }, [activeProjectId, loadSkills]);

  useEffect(() => {
    setBrokenSkillIcons({});
  }, [skills]);

  const {
    importSource,
    setImportSource,
    importName,
    setImportName,
    importOverwrite,
    setImportOverwrite,
    importPending,
    addSkillModalOpen,
    setAddSkillModalOpen,
    handleSubmitImport,
    handleOpenAddSkillModal,
  } = useSkillsImportFlow({
    activeConversationId,
    assistantEnabled,
    onSubmit,
    showStatus,
    loadSkills,
    // The person can open chat from the toast or the setup line.
    onOpenChat: () => openPanelTab("chat"),
  });

  const handleBootstrapSkills = useCallback(async () => {
    const projectId = activeProjectId?.trim() ?? "";
    if (!projectId) {
      return;
    }

    setBootstrapPending(true);
    try {
      const result = await controllerClient.projects.bootstrapMemory({
        projectId,
      });
      if (!result) {
        throw new Error("Unable to reach project bootstrap service.");
      }

      const status = describeProjectMemoryBootstrapResult(result, "install-default-skills");
      if (!status) {
        throw new Error(result.reason ?? "Unable to install default skills.");
      }
      showStatus(status.message, status.intent, status.duration);
      if (status.committed && typeof window !== "undefined") {
        window.dispatchEvent(
          new CustomEvent("instafy:workspace-commit", { detail: { projectId } }),
        );
      }

      await loadSkills();
    } catch (bootstrapError) {
      const message =
        bootstrapError instanceof Error
          ? bootstrapError.message
          : "Unable to bootstrap default skills.";
      showStatus(message, "error", 4500);
    } finally {
      setBootstrapPending(false);
    }
  }, [activeProjectId, loadSkills, showStatus]);

  const handleOpenSkillFile = useCallback(
    (skill: SkillItem) => {
      if (typeof window !== "undefined") {
        const detail: {
          path: string;
          projectId?: string | null;
          source?: string;
          markdownView?: "edit" | "preview";
          preferPreview?: boolean;
        } = {
          path: skill.filePath,
          source: "skills-panel",
          projectId: activeProjectId ?? null,
          markdownView: "preview",
          preferPreview: true,
        };
        const runtimeWindow = window as typeof window & {
          __INSTAFY_PENDING_OPEN_WORKSPACE_FILE__?: typeof detail | null;
        };
        runtimeWindow.__INSTAFY_PENDING_OPEN_WORKSPACE_FILE__ = detail;
        openPanelTab("code");
        window.dispatchEvent(new CustomEvent("instafy:open-workspace-file", { detail }));
        return;
      }
    },
    [activeProjectId, openPanelTab],
  );

  const handleToggleSkill = useCallback(
    async (skill: SkillItem, enabled: boolean) => {
      if (!activeProjectId || skill.status === (enabled ? "enabled" : "disabled")) {
        return;
      }
      const projectId = activeProjectId.trim();
      if (!projectId) {
        return;
      }

      const sourcePath = enabled ? skill.disabledPath : skill.enabledPath;
      const targetPath = enabled ? skill.enabledPath : skill.disabledPath;

      setTogglePendingSkillId(skill.id);
      try {
        if (versioned) {
          const toggled = await toggleSkillAsVersion({
            projectId,
            versioning: filesVersioning,
            sourcePath,
            targetPath,
            enabled,
            slug: skill.slug,
            title: skill.title,
          });
          if (!toggled.ok) {
            throw new Error(toggled.message);
          }
          showStatus(`${skill.title} is now ${enabled ? "active" : "inactive"}.`, "success", 3000);
          await loadSkills();
          return;
        }
        const sourceFile = await controllerClient.workspace.files.read({
          projectId,
          path: sourcePath,
          runtimeId: effectiveRuntimeId ?? null,
        });
        if (!sourceFile || sourceFile.contentText == null) {
          throw new Error(`Unable to read ${sourcePath}.`);
        }

        const writeResult = await controllerClient.workspace.files.write({
          projectId,
          path: targetPath,
          content: sourceFile.contentText,
          runtimeId: effectiveRuntimeId ?? null,
        });
        if (!writeResult?.ok) {
          throw new Error(`Unable to write ${targetPath}.`);
        }

        const deleteResult = await controllerClient.workspace.files.delete({
          projectId,
          path: sourcePath,
          runtimeId: effectiveRuntimeId ?? null,
        });
        if (!deleteResult?.ok) {
          throw new Error(`Unable to delete ${sourcePath}.`);
        }

        showStatus(
          `${skill.title} is now ${enabled ? "active" : "inactive"}.`,
          "success",
          3000,
        );
        await loadSkills();
      } catch (toggleError) {
        const message =
          toggleError instanceof Error
            ? toggleError.message
            : "Unable to update skill state.";
        showStatus(message, "error", 4500);
      } finally {
        setTogglePendingSkillId(null);
      }
    },
    [activeProjectId, effectiveRuntimeId, filesVersioning, loadSkills, showStatus, versioned],
  );

  const handleUninstallSkill = useCallback(
    async (skill: SkillItem) => {
      const projectId = activeProjectId?.trim() ?? "";
      if (!projectId) {
        showStatus("Select a space before uninstalling skills.", "warning", 3000);
        return;
      }

      setUninstallPendingSkillId(skill.id);
      try {
        if (versioned) {
          const removed = await uninstallSkillAsVersion({
            projectId,
            versioning: filesVersioning,
            directoryPath: skill.directoryPath,
            slug: skill.slug,
            title: skill.title,
          });
          if (!removed.ok) {
            throw new Error(removed.message);
          }
        } else {
          const deleteParams = {
            projectId,
            path: skill.directoryPath,
            runtimeId: effectiveRuntimeId ?? null,
          };

          let result = await controllerClient.workspace.files.delete(deleteParams);
          if (!result?.ok || !result.deleted) {
            await new Promise((resolve) => {
              if (typeof window === "undefined") {
                setTimeout(resolve, 250);
                return;
              }
              window.setTimeout(resolve, 250);
            });
            result = await controllerClient.workspace.files.delete(deleteParams);
          }

          if (!result?.ok || !result.deleted) {
            throw new Error("Unable to uninstall skill.");
          }
        }

        setBrokenSkillIcons((current) => {
          if (!current[skill.id]) {
            return current;
          }
          const next = { ...current };
          delete next[skill.id];
          return next;
        });
        showStatus(`Uninstalled ${skill.title}.`, "success", 3000);
        await loadSkills();
      } catch (uninstallError) {
        const message =
          uninstallError instanceof Error
            ? uninstallError.message
            : "Unable to uninstall skill.";
        showStatus(message, "error", 4500);
      } finally {
        setUninstallPendingSkillId(null);
      }
    },
    [activeProjectId, effectiveRuntimeId, filesVersioning, loadSkills, showStatus, versioned],
  );

  const hasProject = Boolean(activeProjectId && activeProjectId.trim().length > 0);
  const handleConnectTool = () => {
    if (!activeProjectId) return;
    requestConnectTools({ projectId: activeProjectId, conversationId: activeConversationId });
    requestUrlPush();
    openPanelTab("chat", { activate: true });
  };

  return (
    <SettingsShell testId="skills-panel" title="Skills" width="comfortable">
      <InstalledSkillsSection
        hasProject={hasProject}
        loading={loading}
        setup={setupLabel ? { label: setupLabel, openChat: () => openPanelTab("chat", { activate: true }) } : null}
        skills={ownSkills}
        includedSkills={includedSkills}
        error={error}
        workspaceUnavailable={workspaceIssue !== null}
        bootstrapPending={bootstrapPending}
        brokenSkillIcons={brokenSkillIcons}
        togglePendingSkillId={togglePendingSkillId}
        uninstallPendingSkillId={uninstallPendingSkillId}
        onReload={() => {
          void loadSkills(true);
        }}
        onConnectTool={handleConnectTool}
        onBootstrapSkills={() => {
          void handleBootstrapSkills();
        }}
        onOpenAddSkillModal={() => handleOpenAddSkillModal()}
        onMarkSkillIconBroken={(skillId) => {
          setBrokenSkillIcons((current) => {
            if (current[skillId]) {
              return current;
            }
            return { ...current, [skillId]: true };
          });
        }}
        onToggleSkill={(skill, enabled) => {
          void handleToggleSkill(skill, enabled);
        }}
        onUninstallSkill={(skill) => {
          void handleUninstallSkill(skill);
        }}
        onOpenSkillFile={handleOpenSkillFile}
      />
      <SkillsImportModal
        isOpen={addSkillModalOpen}
        onOpenChange={setAddSkillModalOpen}
        importPending={importPending}
        importSource={importSource}
        onImportSourceChange={setImportSource}
        importName={importName}
        onImportNameChange={setImportName}
        importOverwrite={importOverwrite}
        onImportOverwriteChange={setImportOverwrite}
        hasProject={hasProject}
        workspaceUnavailable={workspaceIssue !== null}
        onBrowseSkills={() => guardNavigation(() => {
          setAddSkillModalOpen(false);
          handleConnectTool();
        })}
        onSubmitImport={() => {
          if (workspaceIssue) return;
          void handleSubmitImport({ closeModalOnSuccess: true });
        }}
      />

      {isAssistantTyping && !setupLabel ? (
        <Text variant="caption" tone="muted">
          Assistant is currently processing a run. Skill list refreshes automatically after commits.
        </Text>
      ) : null}
    </SettingsShell>
  );
}
