import { buildConnectorImportMessage, isConnectorAvailable, pinnedConnectorSources, SKILL_CONNECTORS, type SkillConnector } from "./connectors";

// Local matching only. The caller checks the installed copy or asks for consent.
// Browse keywords are intentionally broader. Do not rank conflicting tools.
export function suggestedConnector(draft: string, catalog = SKILL_CONNECTORS): SkillConnector | null {
  const text = draft.trim().toLowerCase();
  if (!text || text.startsWith("/") || text.includes("@") || text.includes("://")) return null;
  // A standalone setup request can name any available plugin, including
  // one that needs settings. Never infer that intent from a mention alone.
  const request = text.replace(/[ \t]+/g, " ")
    .replace(/^(?:hey|hi|hello),? /, "")
    .replace(/^(?:can|could|would) you /, "");
  const setup = request.match(
    /^(?:please )?(?:connect(?: me)?(?: with| to)?|link|set up) (?:my )?(.+?)(?: account| workspace)?(?:,? please)?[.!?]{0,3}$/,
  );
  if (setup) {
    const named = catalog.filter(c => isConnectorAvailable(c) &&
      (c.name.toLowerCase() === setup[1] || c.skillName === setup[1]));
    return named.length === 1 ? named[0] : null;
  }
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

// Only the preview changes. The server keeps its original command and the
// person's matching, approved task together until dispatched or removed.
export function queuedConnectorRequest(
  message: string, metadata?: Record<string, unknown> | null, catalog = SKILL_CONNECTORS,
) {
  const text = metadata?.displayContent;
  if (typeof text !== "string" || !text || metadata?.dispatchContent !== message) return null;
  // A machine can wake after Studio has picked up a new catalog version.
  // Never reinterpret a custom URL or a floating branch as an approved pin.
  const suggested = suggestedConnector(text, catalog);
  const matches = catalog.some(c => (c.offer || c === suggested) && pinnedConnectorSources(c.plugin).some(source =>
    message === buildConnectorImportMessage({ ...c, source }) + " --request\n" + text
  ));
  return matches ? text : null;
}
