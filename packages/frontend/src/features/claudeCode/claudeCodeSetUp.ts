import { CLAUDE_CODE_COPY, claudeCodeLoginRefusalSentence } from "./claudeCodeCopy";
import {
  claudeCodeLoginSetUpHere,
  invokeClaudeCodeDesktopAction,
  type ClaudeCodeDesktopFolderChoice,
  type ClaudeCodeDesktopStatus,
} from "./claudeCodeDesktop";
import { claudeCodeLoginsSnapshot, loadClaudeCodeLogins, type ClaudeCodeLogin } from "./claudeCodeLoginsStore";
import { effectiveClaudeCodeLoginId } from "./claudeCodeSignIns";

/*
 * Setting up a person's Claude Code login on this computer, through Desktop's
 * own consent dialog (docs/Local-Engine-Turns.md 11.19): what the row in Your
 * AI and the choice in the Add AI connection window both do.
 */

const LOGINS = CLAUDE_CODE_COPY.yourAi.logins;

// The controller client reads the session, which imports the application's
// feature composition and so this module: it is loaded when the person changes
// a login, never while the feature manifest is being evaluated.
export const loginsClient = () => import("../../services/runtimeController/claudeCodeLogins");

/** Desktop's answer to a change, with the words of a step after it that failed, such as a delete. */
export type DesktopChangeOutcome = { answer: ClaudeCodeDesktopStatus; error?: string | null };

/** A change to the person's logins the controller refused, in a plain sentence. */
export class ClaudeCodeLoginChangeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ClaudeCodeLoginChangeError";
  }
}

/**
 * Asks Desktop to set up a login on this computer, through its own consent
 * dialog: the first one here (`folder` null) in the folder the login shell
 * names, or the usual one, and another in the folder chosen.
 */
export function setUpHere(
  login: ClaudeCodeLogin,
  folder: ClaudeCodeDesktopFolderChoice | null,
  controllerUrl: string | null,
): Promise<ClaudeCodeDesktopStatus> {
  const consent = { loginId: login.id, label: login.label };
  return invokeClaudeCodeDesktopAction(
    folder ? { action: "addLogin", login: consent, folder } : { action: "enable", login: consent },
    controllerUrl,
  );
}

/**
 * Creates a login, has Desktop set it up on this computer, and deletes it
 * again when Desktop didn't (the person cancelled its dialog, or Desktop
 * refused): a login no computer has set up would only be in the way.
 */
export async function createAndSetUpLogin(
  label: string,
  setUp: (login: ClaudeCodeLogin) => Promise<ClaudeCodeDesktopStatus>,
): Promise<DesktopChangeOutcome> {
  const client = await loginsClient();
  const normalized = client.normalizeClaudeCodeLoginLabel(label);
  if (!normalized) {
    throw new ClaudeCodeLoginChangeError(LOGINS.errors.labelInvalid);
  }
  const created = await client.createClaudeCodeLogin(normalized);
  if (!created.success) {
    throw new ClaudeCodeLoginChangeError(claudeCodeLoginRefusalSentence(created.code));
  }
  const login = created.login;
  let answer: ClaudeCodeDesktopStatus;
  try {
    answer = await setUp(login);
  } catch (error) {
    await client.deleteClaudeCodeLogin(login.id).catch(() => null);
    throw error;
  }
  if (!claudeCodeLoginSetUpHere(answer, login.id)) {
    await client.deleteClaudeCodeLogin(login.id).catch(() => null);
  }
  return { answer };
}

/**
 * Use Claude Code on this computer while it is off, for a copy Desktop can
 * use: Desktop's dialog for the login the person has, as that login's own
 * Set up on this computer asks for it (11.19); with several, the one
 * `preferredId` names, else their first. Only a person who has none gets one
 * made first, named "Claude Code", and only by a list read now when the last
 * one named none: a second login would leave their agents waiting for the one
 * they have.
 */
export async function turnOnClaudeCodeHere(
  controllerUrl: string | null,
  preferredId: string | null,
): Promise<DesktopChangeOutcome> {
  const known = claudeCodeLoginsSnapshot();
  const listed = known?.length ? known : await loadClaudeCodeLogins();
  if (!listed) {
    throw new ClaudeCodeLoginChangeError(LOGINS.errors.listFailed);
  }
  const id = effectiveClaudeCodeLoginId(listed, preferredId);
  const theirs = listed.find((login) => login.id === id);
  return theirs
    ? { answer: await setUpHere(theirs, null, controllerUrl) }
    : createAndSetUpLogin(LOGINS.defaultLabel, (login) => setUpHere(login, null, controllerUrl));
}
