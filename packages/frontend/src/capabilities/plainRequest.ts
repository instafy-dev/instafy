/** Longer than any one request with every courtesy around it. */
const MAX_PLAIN_REQUEST_LENGTH = 140;

const LEAD_IN =
  /^(?:(?:hey|hi|hello|ok|okay|yo|so|now|well|alright|please|quickly|just|buddy|camera|octo|robot)\b[\s,.!:;–—-]*|(?:can|could|would|will) you\s+)+/u;

const CLOSING = /(?:[\s,]+(?:please|right now|now|for me|again|quickly|here|thanks|thank you))*[\s,.!?…]*$/u;

/**
 * What a short message asks for without its courtesies: "hey camera, can you
 * take a photo please?" is "take a photo". Null for a message too long to be
 * one request and nothing else. Takes the message lower-cased, on one line.
 *
 * A camera or a lamp takes a message away from the agent, so its matcher
 * compares the whole of what is left, never words inside it. "Add a
 * light/dark theme toggle" and "look at this error" hold a lamp's and a
 * camera's words, and are the agent's work.
 */
export function plainRequest(normalizedPrompt: string): string | null {
  if (normalizedPrompt.length > MAX_PLAIN_REQUEST_LENGTH) {
    return null;
  }
  return normalizedPrompt.replace(LEAD_IN, "").replace(CLOSING, "");
}
