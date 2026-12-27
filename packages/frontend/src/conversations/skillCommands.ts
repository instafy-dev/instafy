const SKILL_FILE_NAME = "SKILL.md";
const SKILLS_FOLDER_NAMES = new Set([".agents", "skills"]);

export function normalizeSkillName(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function humanizeSkillName(value: string): string {
  const normalized = value
    .trim()
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ");
  if (!normalized) {
    return "Unnamed skill";
  }
  return normalized
    .split(" ")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function splitSourcePath(value: string): string[] {
  return value
    .replace(/\\+/g, "/")
    .split("/")
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);
}

/**
 * Human label for the toast after a send: the repo name for a bare repo, a
 * tree root or a `.agents/skills` folder; the folder name for one skill
 * folder; the parent folder for a SKILL.md link; the last path segment for a
 * workspace path; the trimmed source when nothing better exists.
 */
export function deriveSkillSourceLabel(source: string): string {
  const trimmed = source.trim();
  if (!trimmed) {
    return trimmed;
  }

  const stripGitSuffix = (value: string) => value.replace(/\.git$/i, "");

  const labelFromPath = (segments: string[]): string | null => {
    const meaningful = [...segments];
    while (meaningful.length > 0) {
      const last = meaningful[meaningful.length - 1] ?? "";
      if (last.toLowerCase() === SKILL_FILE_NAME.toLowerCase()) {
        meaningful.pop();
        continue;
      }
      if (SKILLS_FOLDER_NAMES.has(last.toLowerCase())) {
        meaningful.pop();
        continue;
      }
      break;
    }
    const last = meaningful[meaningful.length - 1];
    return last ? last : null;
  };

  try {
    const parsed = new URL(trimmed);
    const segments = parsed.pathname
      .split("/")
      .map((segment) => segment.trim())
      .filter((segment) => segment.length > 0);
    if (segments.length === 0) {
      return trimmed;
    }
    if (parsed.hostname.toLowerCase() === "github.com" && segments.length >= 2) {
      const repo = stripGitSuffix(segments[1] ?? "");
      if (segments.length >= 4 && (segments[2] === "blob" || segments[2] === "tree")) {
        const label = labelFromPath(segments.slice(4));
        return label ?? repo ?? trimmed;
      }
      return repo || trimmed;
    }
    return labelFromPath(segments.map(stripGitSuffix)) ?? trimmed;
  } catch {
    return labelFromPath(splitSourcePath(trimmed)) ?? trimmed;
  }
}

/** `/skills <command> <source>[ --name <name>]`, as every line that brings in a skill starts. */
function skillLine(command: "import" | "update", source: string, skillName?: string | null): string[] {
  const trimmed = source.trim();
  if (!trimmed) {
    throw new Error("Skill source is required.");
  }
  if (/\s/.test(trimmed)) {
    throw new Error("Skill source cannot contain spaces.");
  }
  const name = normalizeSkillName(skillName ?? "");
  return [`/skills ${command}`, trimmed, ...(name ? ["--name", name] : [])];
}

export type BuildSkillImportMessageParams = {
  source: string;
  skillName?: string | null;
  overwrite?: boolean;
  start?: boolean;
};

/**
 * The one line every surface sends to add a skill:
 * `/skills import <source>[ --name <name>][ --overwrite][ --start]`.
 * Order is fixed: name, overwrite, start.
 */
export function buildSkillImportMessage(params: BuildSkillImportMessageParams): string {
  const parts = skillLine("import", params.source, params.skillName);
  if (params.overwrite) {
    parts.push("--overwrite");
  }
  if (params.start) {
    parts.push("--start");
  }
  return parts.join(" ");
}

/**
 * The line of Connect's Update: it replaces the skill's folder and starts no
 * setup. It is not an import with `--overwrite`, because a machine with an
 * older Instafy would then delete the folder with any edit that the space has
 * not saved. Such a machine refuses a command it does not know.
 */
export function buildSkillUpdateMessage(source: string, skillName: string): string {
  return skillLine("update", source, skillName).join(" ");
}

const SKILL_IMPORT_PREFIX = /^\s*\/skills\s+(?:import|update)(?:\s|$)/i;

export type ParsedSkillImportMessage = {
  source: string;
  /** The normalized `--name` value, or null when the line has none. */
  skillName: string | null;
};

/**
 * Reads a line that buildSkillImportMessage or buildSkillUpdateMessage wrote,
 * or a person typed in the same shape: `/skills import <source>` or
 * `/skills update <source>` with flags in any order after it.
 */
export function parseSkillImportMessage(text: string): ParsedSkillImportMessage | null {
  // Checked before splitting, so an ordinary long message costs one match.
  if (!SKILL_IMPORT_PREFIX.test(text)) {
    return null;
  }
  const line = text.trim();
  if (/[\r\n]/.test(line)) return null;
  const tokens = line.split(/\s+/);
  const source = tokens[2];
  if (!source || source.startsWith("--")) return null;

  // Only abbreviate commands we understand. Never hide extra words, or a
  // second destination that the runtime would use instead of the first.
  let skillName: string | null = null;
  for (let index = 3; index < tokens.length; index += 1) {
    const flag = tokens[index]?.toLowerCase();
    if (flag === "--overwrite" || (flag === "--start" && !isSkillUpdate(line))) continue;
    if (flag !== "--name" || skillName) return null;
    const name = tokens[++index];
    if (!name || name.startsWith("--")) return null;
    skillName = normalizeSkillName(name);
    if (!skillName) return null;
  }
  return { source, skillName };
}

export function isSkillUpdate(text: string): boolean {
  return /^\s*\/skills\s+update\s/i.test(text);
}

export function buildSkillStartMessage(slug: string): string {
  return `/skills start ${slug.trim()}`;
}

/**
 * Whether a person's message opens a skill setup: `/skills start <name>` or a
 * `/skills import` line with `--start`. Like the runtime's own parser
 * (`is_skill_setup_opener`), it reads the first line and accepts `/skill`.
 */
export function isSkillSetupOpener(text: string): boolean {
  const tokens = (text.trim().split("\n", 1)[0] ?? "").trim().split(/\s+/);
  if (!/^\/skills?$/i.test(tokens[0] ?? "")) {
    return false;
  }
  const subcommand = (tokens[1] ?? "").toLowerCase();
  if (subcommand === "start") {
    return tokens.length === 3;
  }
  return subcommand === "import" &&
    Boolean(tokens[2]) &&
    !tokens[2].startsWith("--") &&
    tokens.slice(3).some((token) => token.toLowerCase() === "--start");
}
