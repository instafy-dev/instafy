import { canStoreText } from "../../../conversations/chatDraft";

const COMPOSER_INLINE_COMPLETION_MIN_CHARS = 3;
const COMPOSER_INLINE_COMPLETION_PATH_PREFIX = ".instafy/chat";
const COMPOSER_INLINE_BRIDGE_PUNCTUATION_PATTERN = /[.!?]$/;
const COMPOSER_INLINE_REMAINDER_WORD_START_PATTERN = /^[A-Za-z0-9"'([{]/;
export const COMPOSER_INLINE_COMPLETION_DEBOUNCE_MS = 400;
// Ghost text in the chat composer is opt-in: every pause while typing would
// otherwise send the draft to a model before the user presses send, which
// costs a managed-lane call and moves unsent text off the device.
export const COMPOSER_INLINE_COMPLETION_PREFERENCE_KEY = "instafy.composer.inlineCompletion";

export function readComposerInlineCompletionPreference(storage?: Pick<Storage, "getItem"> | null): boolean {
  try {
    const source = storage === undefined ? window.localStorage : storage;
    return source?.getItem(COMPOSER_INLINE_COMPLETION_PREFERENCE_KEY) === "1";
  } catch {
    return false;
  }
}

export function writeComposerInlineCompletionPreference(enabled: boolean) {
  try {
    window.localStorage.setItem(COMPOSER_INLINE_COMPLETION_PREFERENCE_KEY, enabled ? "1" : "0");
  } catch {
    // The preference still applies in this tab when storage is disabled.
  }
}

export function subscribeComposerInlineCompletionPreference(apply: (enabled: boolean) => void) {
  const refresh = (event: StorageEvent) => {
    if (event.key !== null && event.key !== COMPOSER_INLINE_COMPLETION_PREFERENCE_KEY) return;
    try {
      if (event.storageArea && event.storageArea !== window.localStorage) return;
    } catch {
      apply(false);
      return;
    }
    // A clear has no key. Read the current device preference so a delayed
    // notification can't restore an opt-in that has since been revoked.
    apply(readComposerInlineCompletionPreference());
  };
  window.addEventListener("storage", refresh);
  apply(readComposerInlineCompletionPreference());
  return () => window.removeEventListener("storage", refresh);
}

export function buildComposerInlineCompletionPath(
  conversationId: string | null | undefined,
): string {
  const normalizedConversationId =
    typeof conversationId === "string"
      ? conversationId.trim().replace(/[^a-z0-9_-]+/gi, "-")
      : "";
  return `${COMPOSER_INLINE_COMPLETION_PATH_PREFIX}/${normalizedConversationId || "composer"}.md`;
}

export function shouldRequestComposerInlineCompletion(params: {
  projectId: string | null;
  inputValue: string;
  anyAgentsEnabled: boolean;
  credentialsReady: boolean;
  hasImageAttachments: boolean;
  onboardingInputLocked: boolean;
  sendingAttachment: boolean;
  inlineCompletionEnabled: boolean;
}): boolean {
  if (!params.inlineCompletionEnabled) {
    return false;
  }
  if (!params.projectId || !params.anyAgentsEnabled || !params.credentialsReady) {
    return false;
  }
  if (params.hasImageAttachments || params.onboardingInputLocked || params.sendingAttachment) {
    return false;
  }

  const normalizedInput = params.inputValue;
  if (normalizedInput.length > 2000 || /[\r\n@＠﹫`]/u.test(normalizedInput) || !canStoreText(normalizedInput)) {
    return false;
  }
  if (normalizedInput.trim().length < COMPOSER_INLINE_COMPLETION_MIN_CHARS) {
    return false;
  }
  if (normalizedInput.trimStart().startsWith("/")) {
    return false;
  }

  return true;
}

export function buildComposerInlineSuggestion(
  inputValue: string,
  completion: string | null | undefined,
): string | null {
  if (typeof completion !== "string" || !completion.trim() || completion.length > 240 ||
      /[\p{Cc}\p{Cf}@＠﹫`]/u.test(completion) || !canStoreText(inputValue + completion)) {
    return null;
  }
  const normalizedInput = inputValue.replace(/\r/g, "");
  if (completion.trimStart().startsWith(normalizedInput)) return null;
  const normalizedCompletion = normalizeComposerCompletionTail(normalizedInput, completion);
  if (normalizedCompletion.length === 0) {
    return null;
  }
  return `${normalizedInput}${normalizedCompletion}`;
}

export function normalizeComposerCompletionTail(inputValue: string, completion: string): string {
  if (completion.length === 0) {
    return "";
  }
  if (/\s$/.test(inputValue)) return completion.trimStart();
  if (/^\s/.test(completion)) {
    return completion;
  }
  if (!COMPOSER_INLINE_BRIDGE_PUNCTUATION_PATTERN.test(inputValue)) {
    return completion;
  }
  if (!COMPOSER_INLINE_REMAINDER_WORD_START_PATTERN.test(completion)) {
    return completion;
  }
  return ` ${completion}`;
}
