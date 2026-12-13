import { extractAtMentionHandles, routedAgentMentions } from "./assistantMentions";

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
  // One agent can interpret all the steps in the original message. Match
  // dispatch's check before filtering out any unrecognized recipients.
  if (mentions.length > 1 && extractAtMentionHandles(input).length === 1) {
    mentions.length = 1;
  }
  const leading = mentions.length > 0 && !input.slice(0, mentions[0]!.index).trim();
  const joined = (words: string) => words.split(/[\s,;:]+/).every((word) => !word || /^(and|&|\+|plus)$/i.test(word));
  const seen = new Set<string>();
  const steps = [];
  for (let start = 0; start < mentions.length;) {
    let end = start + 1;
    while (end < mentions.length && joined(input.slice(mentions[end - 1]!.end, mentions[end]!.index))) end++;
    const index = mentions[start]!.index;
    const next = mentions[end]?.index;
    const words = input.slice(mentions[end - 1]!.end, next);
    const before = start ? input.slice(mentions[start - 1]!.end, index) : "";
    const dependent = leading && start > 0 && (ending.test(before) || opening.test(words));
    const task = withoutLink(words.replace(opening, ""));
    const segment = next == null ? input.slice(index).trimEnd() : withoutLink(input.slice(index, next));
    for (let i = start; i < end; i++) {
      const handle = mentions[i]!.handle;
      const repeated = seen.has(handle);
      seen.add(handle);
      steps.push({
        handle, repeated, index, segment, dependent,
        repeatedTask: repeated && dependent && !joined(task) && /[\p{L}\p{N}]/u.test(task),
        shared: !leading || end - start > 1,
        startsGroup: start === i,
      });
    }
    start = end;
  }
  return steps;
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
