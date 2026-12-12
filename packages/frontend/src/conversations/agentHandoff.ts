import { routedAgentMentions } from "./assistantMentions";

// Mirror message_turns::follows_on and dispatch::build_prompt_segments_by_handle.
// Only an explicit dependency implies success. Writers can take turns for other reasons.
const ending = /(?<![\p{L}\p{N}'])(?:(?:and )?(?:then|afterwards|after that)|afterward|after this|(?:when|once) (?:done|finished|(?:that|it)(?:'s| is) done))[\s,:;]*$/iu;
const opening = /^\s*(?:then|next|afterwards?|after that|after this)(?![\p{L}\p{N}])/iu;

function withoutLink(text: string): string {
  const match = ending.exec(text);
  return (match ? text.slice(0, match.index).replace(/[\s,;-]+$/, "") : text)
    .trimEnd().replace(/[,;]+$/, "").trimEnd().replace(/\s+(and|&|\+|plus)$/i, "")
    .replace(/[\s,;]+$/, "");
}

export function agentSteps(input: string, allowedHandles: Iterable<string>) {
  const mentions = routedAgentMentions(input, allowedHandles);
  const leading = mentions.length > 0 && !input.slice(0, mentions[0]!.index).trim();
  const seen = new Set<string>();
  return mentions.map(({ handle, index, end }, i) => {
    const next = mentions[i + 1];
    const words = input.slice(end, next?.index);
    const previous = mentions[i - 1];
    const before = previous ? input.slice(previous.end, index) : "";
    const repeated = seen.has(handle);
    seen.add(handle);
    return {
      handle,
      repeated,
      index,
      segment: next ? withoutLink(input.slice(index, next.index)) : input.slice(index).trimEnd(),
      dependent: leading && !!previous && (ending.test(before) || opening.test(words)),
      shared: !leading || (!!next && words.split(/[\s,;:]+/).every((word) => !word || /^(and|&|\+|plus)$/i.test(word))),
    };
  });
}

/** A retry must never forward another agent's instructions or guess at a shared task. */
export function agentPromptSegment(input: string, handle: string, allowedHandles: Iterable<string>): string | null {
  const steps = agentSteps(input, allowedHandles);
  if (steps.length < 2 || steps.some((s) => s.repeated || s.shared || !/\s+\S/.test(s.segment))) return null;
  const step = steps.find((s) => s.handle === handle.replace(/^@/, "").toLowerCase());
  // Literal mentions and nested commands can be reinterpreted when moved to a new message.
  if (!step || step.segment.slice(1).includes("@")) return null;
  return step.segment;
}
