import history from "../../../../plugins/pluginFiles.json";
import { SKILL_CONNECTORS, type SkillConnector } from "../connectors";

// A space's copy of a listed plugin, and the listings its server gives. Every
// file's path in the skills folder has its fingerprint, or null for none.
export type Copy = Record<string, string | null>;

export function listedPlugin(skillName: string): SkillConnector {
  return SKILL_CONNECTORS.find((entry) => entry.skillName === skillName)!;
}

export function pluginFiles(skillName: string) {
  return history[skillName as keyof typeof history] as {
    files: Record<string, string>;
    older: Record<string, string[]>;
  };
}

/** The listed version. `change` gets its files by their path in the plugin. */
export function copyOf(skillName: string, change: (files: Copy) => void = () => {}): Copy {
  const files: Copy = { ...pluginFiles(skillName).files };
  change(files);
  return Object.fromEntries(Object.entries(files).map(([path, blobOid]) => [`${skillName}/${path}`, blobOid]));
}

/** The listed version with one file as an earlier version had it. */
export function earlierCopyOf(skillName: string, change: (files: Copy) => void = () => {}): Copy {
  const { files, older } = pluginFiles(skillName);
  const [file, [blobOid]] = Object.entries(older).find(([path]) => path in files)!;
  return copyOf(skillName, (copy) => {
    copy[file] = blobOid!;
    change(copy);
  });
}

/** Lists a folder of these files. Like the server, it has no answer for a folder that does not exist. */
export function listing(files: Copy, path: string) {
  const children = new Map<string, { name: string; kind: string; blobOid?: string | null }>();
  for (const [file, blobOid] of Object.entries(files)) {
    if (!`.agents/skills/${file}`.startsWith(`${path}/`)) continue;
    const [name, ...rest] = `.agents/skills/${file}`.slice(path.length + 1).split("/");
    children.set(name, rest.length ? { name, kind: "directory" } : { name, kind: "file", blobOid });
  }
  if (children.size === 0) throw new Error("path not found");
  return [...children.values()];
}
