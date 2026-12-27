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
const revisions = ["change", "make", "keep", "set", "turn", "fix", "update", "rewrite", "revise", "shorten", "move"];
const additions = ["use", "check", "explain", "show", "summarize", "compare", "apply", "run", "do", "what about", "how about"];

// Only an early reference links a request to the last confirmed recipient.
// A pronoun later on can refer to an object introduced in this very draft.
export function continuousTypingFollowup(body: string): "revision" | "addition" | null {
  const text = body.toLowerCase().replace(introduction, "").replace(/^actually[ ,]+/, "").replace(introduction, "");
  if (/^(?:no[ ,]+)?i +meant +\S/.test(text) ||
      /^(?:it|that|this|they|those|these) +(?:should|needs? to|has to|still)\b/.test(text)) return "revision";
  if (/^(?:continue|go on|try again|show me more)[.!?…]*$/.test(text) ||
      /^explain +(?:how|why) +(?:it|they|that|this|those|these)\b/.test(text)) return "addition";
  const action = /^([a-z]+|what about|how about) +(it|its|them|their|that|this|those|these|the same)\b/.exec(text);
  if (!action) return null;
  if (revisions.includes(action[1])) return action[2] === "the same" ? "addition" : "revision";
  return additions.includes(action[1]) ? "addition" : null;
}

// A follow-up can have the same recipient but ask for a separate result.
// Only steer an approved request when it changes the work already underway.
// In particular a correction *inside* a new request belongs to that request.
export function shouldSteerContinuousTyping(value: string): boolean {
  const text = value.trim().replace(/^@[\w-]+ +/, "").replace(introduction, "");
  const intent = continuousTypingIntent(text);
  if (intent === "cancel") return false;
  if (/^actually\b/i.test(text)) return intent === "correction";
  return /^instead[ ,]+\S/i.test(text) ||
    /^(?:use|make|set|change) +.+ +instead[.!?…]*$/i.test(text) ||
    continuousTypingFollowup(text) === "revision";
}

// An ambiguous ending invalidates this preview only. A complete replacement
// remains eligible as a single request, including the text it corrects.
export function blocksContinuousSplit(value: string, prefix: string, separateAction = false): boolean {
  return inspect(value, prefix.length, separateAction).blocked;
}
