export type MessageSpeaker = "self" | "other" | "unknown";

// Only the controller can attribute a message relative to the requesting user.
export function messageSpeaker(role: string, speaker: unknown): MessageSpeaker | undefined {
  if (role !== "user") return undefined;
  return speaker === "self" || speaker === "other" || speaker === "unknown" ? speaker : undefined;
}
