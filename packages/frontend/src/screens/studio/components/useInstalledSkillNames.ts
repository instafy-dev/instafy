import { useCallback, useEffect, useRef, useState } from "react";
import type { ControllerRuntimeSkillPack } from "../../../services/runtimeController/runtimes";
import { PRODUCT_CONNECTORS, type SkillConnector } from "./connectors";
import { isVersionedFilesMode, LEGACY_FILES_VERSIONING, type FilesVersioning } from "./filesVersioning";
import { isRuntimeManagedSkill } from "./runtimeSkillPacks";
import { skillsWorkspaceReads } from "./skillsWorkspaceWrites";

const SKILLS_ROOT_PATH = ".agents/skills";
const CONNECTOR_SKILLS = PRODUCT_CONNECTORS.filter(
  (entry): entry is SkillConnector => entry.kind === "skill" && entry.availability === "available",
);

export type ConnectorSkillState = "installed" | "disabled" | "incomplete" | "unavailable" | "conflict";

interface SkillListing {
  scope: string;
  packNames: string | null;
  included: ReadonlySet<string>;
  names: ReadonlySet<string>;
  states: ReadonlyMap<string, ConnectorSkillState>;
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
  const { mode, originId } = isVersionedFilesMode(versioning) ? versioning : LEGACY_FILES_VERSIONING;
  const scope = JSON.stringify([projectId, runtimeId, mode, originId]);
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
    const source = { mode, originId };
    const { list, readText } = skillsWorkspaceReads(source, isVersionedFilesMode(source), runtimeId);
    const entries = await list(id, SKILLS_ROOT_PATH).catch(() => null);
    if (loadVersionRef.current !== version) return;

    const roots = new Map(entries?.map(item => [item.name, item.kind]));
    const states = new Map<string, ConnectorSkillState>();
    const inspect = async ({ skillName, clientFile }: SkillConnector): Promise<ConnectorSkillState | null> => {
      if (!entries) return "unavailable";
      if (!roots.has(skillName)) return null;
      if (roots.get(skillName) !== "directory") return "conflict";
      const directory = `${SKILLS_ROOT_PATH}/${skillName}`;
      const files = await list(id, directory).catch(() => null);
      if (!files) return "unavailable";
      const hasFile = (name: string) => files.some(item => item.kind === "file" && item.name === name);
      if (!hasFile("SKILL.md")) {
        if (hasFile("SKILL.disabled.md")) return "disabled";
        // Never merge over an existing directory of unknown user files.
        return files.length ? "conflict" : null;
      }
      if (!clientFile || hasFile(clientFile)) return "installed";
      // Some skills ship the entry point in a scripts directory. Only list
      // the reviewed path, never read or execute a workspace script.
      const [folder, filename] = clientFile.split("/");
      if (!filename || !files.some(item => item.kind === "directory" && item.name === folder)) return "incomplete";
      const children = await list(id, `${directory}/${folder}`).catch(() => null);
      if (!children) return "unavailable";
      return children.some(item => item.kind === "file" && item.name === filename) ? "installed" : "incomplete";
    };
    const names = new Set<string>();
    const connectorChecks = CONNECTOR_SKILLS.map(async connector => {
      const state = await inspect(connector);
      if (state) states.set(connector.skillName, state);
      if (state === "installed") names.add(connector.skillName);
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
      const content = await readText(id, `${SKILLS_ROOT_PATH}/${name}/SKILL.md`).catch(() => null);
      if (content && await isRuntimeManagedSkill(content)) included.add(name);
    });
    await Promise.all([...connectorChecks, ...packChecks]);
    if (loadVersionRef.current === version) {
      setListing({ scope, packNames, included, names, states });
      setRefreshing(false);
    }
  }, [scope, projectId, runtimeId, mode, originId, packNames]);

  useEffect(() => () => {
    loadVersionRef.current += 1;
  }, [scope]);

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
  };
}
