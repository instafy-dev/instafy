import {
  getBuiltInAssistantMentionPatternSource,
  getDefaultAssistantHandle,
  listBuiltInAssistantHandles,
  normalizeAgentHandle,
  resolveBuiltInAssistantHandle,
  resolveBuiltInAssistantMentionToken,
  type BuiltInAssistantMentionToken,
} from "../assistants/localBuiltInAssistantCatalog";

export type AssistantMentionToken = BuiltInAssistantMentionToken;

const ASSISTANT_MENTION_PATTERN = new RegExp(
  `^(?:${getBuiltInAssistantMentionPatternSource()})\\b`,
  "i",
);
const AT_MENTION_PATTERN = /(?<![a-z0-9_.-])@([a-z0-9][a-z0-9_-]{0,19})(?![a-z0-9_-])/gi;
const DELEGATED_MESSAGE_PREFIX_PATTERN =
  /\b(?:post|send|write|message|ask|tell|reply)\b[^.!?\n]{0,96}:\s*$/i;
const CHILD_THREAD_DELEGATION_PREFIX_PATTERN =
  /\b(?:that|child|linked|agent|work)\s+(?:thread|conversation|chat)\b[^.!?\n]{0,120}\b(?:post|send|message|ask|tell|address(?:ed)?|mention)\b/i;

export function extractAssistantMentionToken(input: string): AssistantMentionToken | null {
  const match = input.trim().match(ASSISTANT_MENTION_PATTERN);
  if (!match) {
    return null;
  }
  return resolveBuiltInAssistantMentionToken(match[0] ?? "");
}

export function startsWithAssistantMention(input: string): boolean {
  return extractAssistantMentionToken(input) !== null;
}

export function extractAtMentionHandles(input: string, allowedHandles?: Iterable<string> | null): string[] {
  return Array.from(new Set(routedAgentMentions(input, allowedHandles).map(({ handle }) => handle)));
}

/** Keep the positions (and repetitions) of exactly the names that select recipients. */
export function routedAgentMentions(input: string, allowedHandles?: Iterable<string> | null) {
  const mentions: Array<{ handle: string; index: number; end: number }> = [];
  if (!input) {
    return mentions;
  }
  let allowed: Set<string> | null = null;
  if (allowedHandles != null) {
    allowed = new Set<string>();
    for (const handle of allowedHandles) {
      const normalized = normalizeAgentHandle(handle);
      if (normalized) {
        allowed.add(normalized);
      }
    }
  }
  // A block quote is shared text. Preserve offsets for splits and ignore
  // unmatched code fences inside the quote when parsing the next line.
  const unquoted = input.replace(/^[^\S\n]*>[^\n]*/gm, (line) => " ".repeat(line.length));
  for (const match of unquoted.matchAll(AT_MENTION_PATTERN)) {
    if (!shouldRouteAtMention(unquoted, match.index ?? 0)) {
      continue;
    }
    const normalized =
      resolveBuiltInAssistantHandle(match[1] ?? "") ?? normalizeAgentHandle(match[1] ?? "");
    if (!normalized) {
      continue;
    }
    if (allowed && !allowed.has(normalized)) {
      continue;
    }
    const index = match.index ?? 0;
    mentions.push({ handle: normalized, index, end: index + match[0].length });
  }
  return mentions;
}

function isInsideBacktickSpan(input: string, index: number): boolean {
  const prefix = input.slice(0, index);
  return (prefix.match(/`/g)?.length ?? 0) % 2 === 1;
}

function shouldRouteAtMention(input: string, mentionIndex: number): boolean {
  if (isInsideBacktickSpan(input, mentionIndex)) {
    return false;
  }

  const sentenceStart = Math.max(
    input.lastIndexOf(".", mentionIndex),
    input.lastIndexOf("!", mentionIndex),
    input.lastIndexOf("?", mentionIndex),
    input.lastIndexOf("\n", mentionIndex),
  ) + 1;
  const sentencePrefix = input.slice(sentenceStart, mentionIndex);
  const nearbyPrefix = input.slice(Math.max(0, mentionIndex - 140), mentionIndex);

  if (DELEGATED_MESSAGE_PREFIX_PATTERN.test(nearbyPrefix)) {
    return false;
  }
  if (CHILD_THREAD_DELEGATION_PREFIX_PATTERN.test(sentencePrefix)) {
    return false;
  }

  return true;
}

export function normalizeAgentHandles(handles: Iterable<string>): string[] {
  const normalizedHandles: string[] = [];
  const seen = new Set<string>();
  for (const rawHandle of handles) {
    const normalized = resolveBuiltInAssistantHandle(rawHandle) ?? normalizeAgentHandle(rawHandle);
    if (!normalized) {
      continue;
    }
    if (seen.has(normalized)) {
      continue;
    }
    seen.add(normalized);
    normalizedHandles.push(normalized);
  }
  return normalizedHandles;
}

export type ResolvedPromptAgentSelection = {
  activeHandles: string[];
  explicitMentionedHandles: string[];
  mentionedHandles: string[];
  targetHandles: string[];
  /**
   * Whom the person is talking to from here on: an agent they named, or empty
   * for the chat's own agents, once they named Octo. Null when they named
   * nobody and it wasn't known before.
   */
  nextStickyMentionedAgent: string | null;
  usesDefaultAssistantOnly: boolean;
};

export function resolvePromptAgentSelection(input: {
  prompt: string;
  assistantEnabled: boolean;
  extraAgentHandles: Iterable<string>;
  configuredAgentHandles?: Iterable<string> | null;
  stickyMentionedAgent?: string | null;
  /**
   * The agent whose question this prompt answers with a press on a button
   * (conversations/choiceAnswer.ts). It is addressed as if the prompt named
   * it, and the agent the person is talking to stays as it was.
   */
  answersAgentHandle?: string | null;
  /**
   * Whom the prompt is for, where that was settled before it was sent: the
   * agents whose turn it runs again, or whom a stashed draft was written to.
   * Read now it could go elsewhere, as after a reload, which forgets whom the
   * person was talking to. They are then addressed as if the prompt named them.
   */
  targetAgentHandles?: readonly string[] | null;
}): ResolvedPromptAgentSelection {
  const defaultAssistantHandle = getDefaultAssistantHandle();
  const activeHandles = normalizeAgentHandles([
    ...(input.assistantEnabled ? [defaultAssistantHandle] : []),
    ...input.extraAgentHandles,
  ]);

  const allowedMentionHandles = new Set<string>([
    ...listBuiltInAssistantHandles(),
    ...activeHandles,
  ]);
  if (input.configuredAgentHandles) {
    for (const handle of input.configuredAgentHandles) {
      const normalized = resolveBuiltInAssistantHandle(handle) ?? normalizeAgentHandle(handle);
      if (!normalized) {
        continue;
      }
      allowedMentionHandles.add(normalized);
    }
  }

  const answeredHandles = normalizeAgentHandles(
    input.answersAgentHandle ? [input.answersAgentHandle] : [],
  ).filter((handle) => allowedMentionHandles.has(handle));
  const answersQuestion = answeredHandles.length > 0;
  const explicitMentionedHandles = answersQuestion
    ? answeredHandles
    : normalizeAgentHandles(extractAtMentionHandles(input.prompt, allowedMentionHandles));
  let mentionedHandles = explicitMentionedHandles;

  const usesDefaultAssistantOnly =
    input.assistantEnabled && activeHandles.length === 1 && activeHandles[0] === defaultAssistantHandle;
  const stickyCandidateRaw =
    resolveBuiltInAssistantHandle(input.stickyMentionedAgent ?? "") ??
    normalizeAgentHandle(input.stickyMentionedAgent ?? "");
  const stickyCandidate = stickyCandidateRaw && allowedMentionHandles.has(stickyCandidateRaw)
    ? stickyCandidateRaw
    : null;
  // Only a name in the prompt's own words says who the next one is for too.
  const writtenMentions = answersQuestion ? [] : explicitMentionedHandles;
  const explicitCustomMentions = writtenMentions.filter((handle) => handle !== defaultAssistantHandle);
  const explicitAssistantMention = writtenMentions.some((handle) => handle === defaultAssistantHandle);

  let nextStickyMentionedAgent: string | null = stickyCandidate;
  if (explicitCustomMentions.length > 0) {
    nextStickyMentionedAgent = explicitCustomMentions[explicitCustomMentions.length - 1] ?? null;
  } else if (explicitAssistantMention) {
    nextStickyMentionedAgent = "";
  }
  if (explicitMentionedHandles.length === 0 && nextStickyMentionedAgent) {
    mentionedHandles = [nextStickyMentionedAgent];
  }

  const targetHandles = mentionedHandles.length > 0 ? mentionedHandles : activeHandles;
  const settledHandles = normalizeAgentHandles(input.targetAgentHandles ?? []).filter((handle) =>
    allowedMentionHandles.has(handle));
  const goesElsewhere = settledHandles.length > 0 &&
    (settledHandles.length !== targetHandles.length || !settledHandles.every((handle) => targetHandles.includes(handle)));
  return {
    activeHandles,
    explicitMentionedHandles: goesElsewhere ? settledHandles : explicitMentionedHandles,
    mentionedHandles: goesElsewhere ? settledHandles : mentionedHandles,
    targetHandles: goesElsewhere ? settledHandles : targetHandles,
    nextStickyMentionedAgent,
    usesDefaultAssistantOnly,
  };
}
