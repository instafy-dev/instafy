// Only explicit phrases pause auto-send. A bare "wait" or "stop" can still
// become an ordinary request, such as "wait for the build to finish".
const cancellations = [
  "actually wait", "actually stop", "wait stop", "scratch that", "cancel that", "never mind", "nevermind",
];
const corrections = ["actually", "no i meant", "i meant"];
const changes = [...cancellations, ...corrections];
const qualifiers = [
  "but", "except", "unless", "only", "before", "instead", "don't", "do not", "without", "if",
  "until", "on", "with", "for", "in", "by", "to", ...changes,
];
const mention = /^(?:does|did|is|say|phrase|term|words?|called|should|will|must|can|could|would|to|we|you|they|i|he|she)$/;

type Intent = "cancel" | "correction" | null;

function inspect(value: string, cut: number, separateAction = false) {
  // Keep the original offsets for cuts and keep quotes attached to words.
  const words = Array.from(value.matchAll(/[^\s,;:.!?…—]+/g), match => ({
    text: match[0].toLowerCase().replaceAll("’", "'"),
    index: match.index,
  }));
  let intent: Intent = null;
  let blocked = false;
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    const previous = words[i - 1];
    if (previous && mention.test(previous.text) &&
        /^\s+$/.test(value.slice(previous.index + previous.text.length, word.index))) continue;

    const phrase = words.slice(i, i + 3).map(entry => entry.text).join(" ");
    const starts = (cue: string) => phrase === cue || phrase.startsWith(cue + " ");
    if (cancellations.some(starts)) return { intent: "cancel" as const, blocked: true };
    const correction = corrections.find(starts);
    if (correction) {
      const replacement = words[i + correction.split(" ").length];
      if (replacement) intent = "correction";
      // A backlog may contain "then pick a museum for Saturday no I meant
      // Sunday". Keep that correction with its own action. A direct change
      // of mind, a reference back or a cancellation still blocks the cut.
      const laterCorrection = separateAction && correction !== "actually" && word.index > cut &&
        /^\s+then\s+\S+\s+\S+\s+\S+/i.test(value.slice(cut, word.index).trimEnd()) &&
        !/\b(?:first|earlier|previous|original)\b/i.test(value.slice(word.index));
      if (!replacement || (cut <= replacement.index && !laterCorrection)) blocked = true;
    }

    // A partial qualifier immediately after the proposed cut can change its
    // meaning. Further into the next thought, only watch for explicit cues.
    if (word.index >= cut && words.length - i <= 3) {
      const direct = !previous || previous.index < cut;
      const candidates = direct ? qualifiers : changes;
      // Avoid discarding a good preview on the first "a" of "also".
      if (phrase.length >= (direct ? 2 : 3) && candidates.some(cue => cue.startsWith(phrase))) blocked = true;
    }
  }
  return { intent, blocked };
}

export function continuousTypingIntent(value: string): Intent {
  return inspect(value, value.length).intent;
}

const introduction = /^(?:(?:and|then|also|next|now|please|(?:can|could|would|will) you)[ ,]+)+/i;

function withoutIntroduction(value: string) {
  return value.trim().replace(introduction, "").replace(/^actually[ ,]+/i, "").replace(introduction, "");
}

const subjectReference = /^(?:it|that|this|they|those|these) +(?:should|needs? to|has to|still)\b/i;

// Only veto cuts in editable text. Keep a pending modifier with its
// subject even before the next word arrives ("then make it …"). A new
// object ("design this button") can belong to a different recipient.
export function dependsOnDraft(value: string): boolean {
  const text = withoutIntroduction(value).toLowerCase();
  if (subjectReference.test(text) || /(?:^instead[ ,]+| +instead[.!?…]*$)/.test(text)) return true;
  const reference = /^([\p{L}-]+) +(?:it|its|that)\b/u.exec(text);
  return !!reference && !mention.test(reference[1]) && !qualifiers.includes(reference[1]);
}

// Recipient continuity only. Keep the existing set of direct references
// narrow so new topics like "design this button" still get their own route.
// Both revisions and independent questions can address the same recipient.
export function continuousTypingFollowup(body: string): boolean {
  const text = withoutIntroduction(body).toLowerCase();
  return /^(?:no[ ,]+)?i +meant +\S/.test(text) || subjectReference.test(text) ||
    /^(?:continue|go on|try again|show me more)[.!?…]*$/.test(text) ||
    /^explain +(?:how|why) +(?:it|they|that|this|those|these)\b/.test(text) ||
    /^(?:apply|change|check|compare|do|explain|fix|how about|keep|make|move|revise|rewrite|run|set|shorten|show|summarize|turn|update|use|what about) +(?:it|its|them|their|that|this|those|these|the same)\b/.test(text);
}

// An ambiguous ending invalidates this preview only. A complete replacement
// remains eligible as a single request, including the text it corrects.
export function blocksContinuousSplit(value: string, prefix: string, separateAction = false): boolean {
  return inspect(value, prefix.length, separateAction).blocked;
}
