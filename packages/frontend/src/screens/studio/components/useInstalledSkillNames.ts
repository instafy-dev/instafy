import { onSkillsChanged } from "../../../workspace/skillImports";
import { useCallback, useEffect, useRef, useState } from "react";
import type { ControllerWorkspaceEntry } from "../../../sdk/instafy";
import type { ControllerRuntimeSkillPack } from "../../../services/runtimeController/runtimes";
import { SKILL_CONNECTORS, type SkillConnector } from "./connectors";
import { LEGACY_FILES_VERSIONING, type FilesVersioning } from "./filesVersioning";
import { isRuntimeManagedSkill } from "./runtimeSkillPacks";
import { DISABLED_SKILL_FILE_NAME, SKILL_FILE_NAME, SKILLS_ROOT_PATH, useSkillsWorkspace } from "./skillsWorkspaceWrites";

/**
 * "installed" is the version Connect lists, "update" an earlier one. Both have
 * only files that we published. "changed" means Studio cannot verify a copy,
 * for instance because of an edit, missing files or a newer version.
 */
export type ConnectorSkillState = "installed" | "update" | "changed" | "disabled" | "incomplete" | "unavailable" | "conflict";

interface SkillListing {
  scope: string;
  packNames: string | null;
  included: ReadonlySet<string>;
  names: ReadonlySet<string>;
  states: ReadonlyMap<string, ConnectorSkillState>;
}

/** The folders inside a plugin that have one of these files. */
function foldersOf(files: readonly string[]): ReadonlySet<string> {
  return new Set(files.flatMap((file) => {
    const parts = file.split("/").slice(0, -1);
    return parts.map((_, index) => parts.slice(0, index + 1).join("/"));
  }));
}

type PluginFiles = {
  files: Readonly<Record<string, string>>;
  older: Readonly<Record<string, readonly string[]>>;
};

// Several cards can ask for the same chunk before the first request settles.
let fileHistory: Promise<Readonly<Record<string, PluginFiles>>> | undefined;
async function loadFiles(skillName: string): Promise<PluginFiles | undefined> {
  fileHistory ??= import("../../../plugins/pluginFiles.json")
    .then(({ default: history }) => history)
    .catch((error: unknown) => {
      fileHistory = undefined;
      throw error;
    });
  return (await fileHistory)[skillName];
}

/**
 * Compares a space's copy with the published versions. `copy` maps every file
 * to its fingerprint, or to null when the listing has none for it.
 */
function comparePluginCopy(
  { files, older }: PluginFiles,
  entry: string | undefined,
  copy: ReadonlyMap<string, string | null>,
): "installed" | "update" | "changed" {
  let earlier = false;
  for (const [file, fingerprint] of copy) {
    if (fingerprint && Object.hasOwn(files, file) && files[file] === fingerprint) continue;
    if (!fingerprint || !Object.hasOwn(older, file) || !older[file]?.includes(fingerprint)) return "changed";
    // A file that the listed version no longer has may stay behind after an update.
    if (Object.hasOwn(files, file)) earlier = true;
  }
  if (earlier || !copy.has(".instafy-pack.json") || (entry && !copy.has(entry))) return "update";
  // A missing file may just be ignored by Git. It proves neither an older
  // version nor a complete install, so don't claim the copy is up to date.
  return Object.keys(files).some((file) => !LEFT_THERE.has(file) && !copy.has(file)) ? "changed" : "installed";
}

/** What npm, Python and the Finder write in a folder that somebody uses. npm also rewrites a lock file of ours. */
const LEFT_THERE = new Set(["node_modules", "package-lock.json", "__pycache__", ".DS_Store"]);

/** What a space has of a plugin, or null for nothing. Only lists its files, and never reads or runs one. */
async function inspectPlugin(
  { skillName, plugin }: SkillConnector,
  list: (path: string) => Promise<ControllerWorkspaceEntry[] | null>,
  compareVersion = true,
): Promise<ConnectorSkillState | null> {
  const directory = `${SKILLS_ROOT_PATH}/${skillName}`;
  const root = await list(directory).catch(() => null);
  if (!root) return "unavailable";
  const hasFile = (name: string) => root.some(item => item.kind === "file" && item.name === name);
  if (hasFile(DISABLED_SKILL_FILE_NAME)) return hasFile(SKILL_FILE_NAME) ? "conflict" : "disabled";
  if (!hasFile(SKILL_FILE_NAME)) return root.length ? "conflict" : null;

  // The menu and chips only need the guide and the entry point. Load
  // history only when Connect compares an enabled copy.
  if (!compareVersion && !plugin.entry?.includes("/")) {
    return !plugin.entry || hasFile(plugin.entry) ? "installed" : "incomplete";
  }
  const history = compareVersion ? await loadFiles(skillName).catch(() => undefined) : undefined;
  if (compareVersion && !history) return "unavailable";
  const folders = foldersOf(history ? Object.keys({ ...history.older, ...history.files }) : [plugin.entry ?? ""]);
  const copy = new Map<string, string | null>();
  const look = async (folder: string): Promise<boolean> => {
    const items = folder ? await list(`${directory}/${folder}`).catch(() => null) : root;
    if (!items) return false;
    const inner = items.flatMap((item) => {
      const path = folder ? `${folder}/${item.name}` : item.name;
      if (item.kind !== "file" && folders.has(path)) return [path];
      if (LEFT_THERE.has(item.name)) return [];
      // A folder that no version has counts as one unknown file and stays closed.
      if (item.kind === "file") copy.set(path, item.blobOid ?? null);
      else copy.set(`${path}/`, null);
      return [];
    });
    return (await Promise.all(inner.map(look))).every(Boolean);
  };
  if (!(await look(""))) return "unavailable";
  if (!history) return plugin.entry && !copy.has(plugin.entry) ? "incomplete" : "installed";
  const state = comparePluginCopy(history, plugin.entry, copy);
  return state === "changed" && plugin.entry && !copy.has(plugin.entry) ? "incomplete" : state;
}

const EMPTY_NAMES = new Set<string>();
const EMPTY_STATES = new Map<string, ConnectorSkillState>();

// Match the Skills panel's origin. File names establish connector installation
// only, never whether the credentials work or setup has finished.
export function useInstalledSkillNames({
  projectId,
  runtimeId,
  versioning = LEGACY_FILES_VERSIONING,
  runtimePacks,
}: {
  projectId: string | null;
  runtimeId: string | null;
  versioning?: FilesVersioning;
  /** Present while Connect is open. An empty list still requests a fresh check. */
  runtimePacks?: readonly ControllerRuntimeSkillPack[];
}) {
  const { scope, workspaceReads } = useSkillsWorkspace(projectId, runtimeId, versioning);
  // Runtime status polls replace the array even when the packs are unchanged.
  // The controller parser restricts names to lowercase letters, digits and hyphens.
  const packNames = runtimePacks?.map(({ name }) => name).sort().join(" ") ?? null;
  const [listing, setListing] = useState<SkillListing | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const loadVersionRef = useRef(0);

  const refresh = useCallback(async () => {
    const id = projectId?.trim();
    if (!id) {
      setListing(null);
      return;
    }
    const version = ++loadVersionRef.current;
    setRefreshing(true);
    const { list, readText } = workspaceReads;
    const entries = await list(id, SKILLS_ROOT_PATH).catch(() => null);
    if (loadVersionRef.current !== version) return;

    const roots = new Map(entries?.map(item => [item.name, item.kind]));
    const states = new Map<string, ConnectorSkillState>();
    const names = new Set<string>();
    const connectorChecks = SKILL_CONNECTORS.map(async (connector) => {
      const kind = roots.get(connector.skillName);
      if (entries && !kind) return;
      const state = !entries ? "unavailable"
        : kind !== "directory" ? "conflict"
        : await inspectPlugin(connector, (path) => list(id, path), packNames !== null);
      if (state) states.set(connector.skillName, state);
      if (state === "installed" || state === "update" || state === "changed") names.add(connector.skillName);
    });

    // Desktop can materialize a pack in the workspace. Check only a matching
    // SKILL.md, leaving edited, disabled or unreadable copies to Skills.
    const included = new Set<string>();
    const packChecks = (entries && packNames ? packNames.split(" ") : []).map(async (name) => {
      if (!roots.has(name)) {
        included.add(name);
        return;
      }
      if (roots.get(name) !== "directory") return;
      const content = await readText(id, `${SKILLS_ROOT_PATH}/${name}/${SKILL_FILE_NAME}`).catch(() => null);
      if (content && await isRuntimeManagedSkill(content)) included.add(name);
    });
    await Promise.all([...connectorChecks, ...packChecks]);
    if (loadVersionRef.current !== version) return;
    setListing({ scope, packNames, included, names, states });
    setRefreshing(false);
  }, [scope, projectId, workspaceReads, packNames]);

  /** Looks at one plugin alone. Another look, like the ones after an import, can't take its answer away. */
  const check = useCallback(async (connector: SkillConnector) => {
    const id = projectId?.trim();
    return id ? inspectPlugin(connector, (path) => workspaceReads.list(id, path)) : null;
  }, [projectId, workspaceReads]);

  useEffect(() => () => {
    loadVersionRef.current += 1;
  }, [scope]);

  useEffect(() => onSkillsChanged(projectId, refresh), [projectId, refresh]);

  const current = listing?.scope === scope ? listing : null;
  // Refresh on opening Connect (a queued import may have finished), but
  // closing it can reuse the same connector checks for the menu and chips.
  const shouldRefresh = !current || packNames !== null;
  useEffect(() => {
    if (shouldRefresh) void refresh();
  }, [refresh, shouldRefresh]);

  return {
    names: current?.names ?? EMPTY_NAMES,
    states: current?.states ?? EMPTY_STATES,
    includedPacks: runtimePacks && current?.packNames === packNames
      ? runtimePacks.filter((pack) => current.included.has(pack.name))
      : [],
    loading: Boolean(projectId?.trim() && (!current || refreshing || (runtimePacks && current.packNames !== packNames))),
    refresh,
    check,
  };
}

// The quick listing only checks file names. Before starting setup from a
// message or a saved key, require the current published copy. An "update"
// can also mean the entry point is missing, so it cannot prove readiness.
export async function verifyInstalledConnector(
  connector: SkillConnector,
  check: ReturnType<typeof useInstalledSkillNames>["check"],
) {
  const state = await check(connector);
  if (state !== "installed") {
    throw new Error(`Couldn’t verify the installed ${connector.name} plugin. Check it in Skills, then try again.`);
  }
}
