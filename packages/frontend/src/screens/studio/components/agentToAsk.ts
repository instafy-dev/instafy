import { getDefaultAssistantHandle } from "../../../assistants/localBuiltInAssistantCatalog";

/** Who a button's own message can ask, as the chat is at the press. */
export type AskableAgents = {
  /** Who a message that names nobody goes to. */
  currentAgents: readonly string[];
  /** The agents this person can use here. */
  nameableAgents: readonly string[];
  hasTeammates: boolean;
};

/**
 * The one agent a button under or in a message asks ("Explain more", Undo):
 * the agent whose message it is when this person can use it, else the one
 * they talk to here, else Octo. `mention` is the name the button's own
 * message starts with, empty where the message reaches that agent alone by
 * itself. It does not when another one would get it, or when teammates are in
 * the chat: there, a message that names nobody is for them, and agents only
 * decide whether to join in.
 */
export function agentToAsk(
  /** The handle of the agent whose message it is. */
  author: string | null | undefined,
  { currentAgents, nameableAgents, hasTeammates }: AskableAgents,
): { handle: string; mention: string } {
  const handle = author && nameableAgents.includes(author)
    ? author
    : currentAgents[0] ?? getDefaultAssistantHandle();
  const getsItAnyway = !hasTeammates && currentAgents.length === 1 && currentAgents[0] === handle;
  return { handle, mention: getsItAnyway ? "" : `@${handle} ` };
}
