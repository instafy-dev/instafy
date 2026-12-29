import { buildConnectorImportMessage, isConnectorAvailable, pinnedConnectorSources, SKILL_CONNECTORS, type SkillConnector } from "./connectors";

// A hint to show the existing consent sheet, never a dispatch decision.
// Browse keywords are intentionally broader. Do not rank conflicting tools.
export function suggestedConnector(draft: string, catalog = SKILL_CONNECTORS): SkillConnector | null {
  const text = draft.trim().toLowerCase();
  if (!text || text.startsWith("/") || text.includes("@") || text.includes("://")) return null;
  const words = " " + text.replace(/[^\p{L}\p{N}]+/gu, " ") + " ";
  const suffixes = new Set(Array.from(
    text.matchAll(/[\p{L}\p{N}_-]\.([a-z0-9]+)(?=$|[\s`'")\],!?]|\.(?:$|\s))/gu),
    match => match[1],
  ));
  const matches = catalog.filter(c => isConnectorAvailable(c) && !c.secretNames.length && c.offer && (
    c.offer.phrases.some(phrase => words.includes(" " + phrase + " ")) ||
    c.offer.extensions?.some(extension => suffixes.has(extension))
  ));
  return matches.length === 1 ? matches[0] : null;
}

export type ConnectorRequest = {
  draftKey: string;
  text: string;
  recipient: string;
};

// Only public IDs. Routing may propose one, never authorize access or choose a source.
export function pluginSetupCatalog(text: string, included?: readonly { name: string }[]) {
  const plain = text.trim();
  if (!plain || plain.startsWith("/") || plain.includes("@") || plain.includes("://") || plain.includes("\n")) return [];
  return SKILL_CONNECTORS.filter(c => !included?.some(pack => pack.name === c.skillName)).map(c => c.id);
}

// Only the preview changes. The server keeps its original command and the
// person's matching, approved task together until dispatched or removed.
export function queuedConnectorRequest(
  message: string, metadata?: Record<string, unknown> | null, catalog = SKILL_CONNECTORS,
) {
  const text = metadata?.displayContent;
  if (typeof text !== "string" || !text || metadata?.dispatchContent !== message) return null;
  // A machine can wake after Studio has picked up a new catalog version.
  // Never reinterpret a custom URL or a floating branch as an approved pin.
  const matches = catalog.some(c => c.offer && pinnedConnectorSources(c.plugin).some(source =>
    message === buildConnectorImportMessage({ ...c, source }) + " --request\n" + text
  ));
  return matches ? text : null;
}
