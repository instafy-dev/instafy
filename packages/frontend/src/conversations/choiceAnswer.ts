import { isRecord } from "../utils/isRecord";
import { promptMetadataRecords } from "./runFailurePresentation";

/**
 * What a press on a question's button says beside its words: that it answers a
 * question, and which agent asked it (docs/Chat-Activity.md, "A question with
 * buttons"). The words are the whole message, so they can't name the agent.
 *
 * It travels in the message's own metadata: a press that waits in a queue, or
 * is sent again after a failed run or a Stop, still answers that agent and
 * still runs none of the composer's shortcuts.
 */
const CHOICE_ANSWER_METADATA_KEY = "choiceAnswer";

function readChoiceAnswer(metadata: unknown): Record<string, unknown> | null {
  for (const record of promptMetadataRecords(metadata)) {
    const answer = record[CHOICE_ANSWER_METADATA_KEY];
    if (isRecord(answer)) {
      return answer;
    }
  }
  return null;
}

/** The metadata of a press that answers the agent called `agentHandle`. */
export function choiceAnswerMetadata(agentHandle: string | null): Record<string, unknown> {
  return { [CHOICE_ANSWER_METADATA_KEY]: agentHandle ? { agentHandle } : {} };
}

/** Whether a message is a press on a question's button. */
export function isChoiceAnswer(metadata: unknown): boolean {
  return readChoiceAnswer(metadata) !== null;
}

/** The agent such a press answers, or null where none is named. */
export function readChoiceAnswerAgentHandle(metadata: unknown): string | null {
  const handle = readChoiceAnswer(metadata)?.agentHandle;
  return typeof handle === "string" && handle.trim() ? handle.trim() : null;
}

/** The metadata of a press whose words the person has changed: a message of their own. */
export function withoutChoiceAnswer(
  metadata: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  const own = { ...metadata };
  delete own[CHOICE_ANSWER_METADATA_KEY];
  return own;
}

/** The part of a prompt's metadata that sending it again keeps: what makes it a press, if it is one. */
export function carriedChoiceAnswer(metadata: unknown): Record<string, unknown> {
  const answer = readChoiceAnswer(metadata);
  return answer ? { [CHOICE_ANSWER_METADATA_KEY]: answer } : {};
}
