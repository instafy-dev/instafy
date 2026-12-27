// Keep obvious credentials, data URLs and large opaque strings out of draft checks.
export function canStoreText(text: string) {
  return text.trim().length > 0 && text.length <= 64_000 &&
    !/(?:password|passphrase|secret|token|api[ _-]?key|authorization)["']?\s*[:=]|\bbearer\s+|-----BEGIN .*PRIVATE KEY|\b(?:data|blob):|:\/\/[^\s/:@]+:[^\s/@]+@/i.test(text) &&
    !/[A-Za-z0-9_+/=-]{32,}/.test(text);
}

export function isPlainEditorState(value: string | null) {
  if (!value) return true;
  try {
    const parsed = JSON.parse(value);
    if (parsed?.root?.type !== "root") return false;
    // User and agent mentions carry identity beyond their visible text.
    return !/"type"\s*:\s*"(?!text"|root"|paragraph"|linebreak")/.test(value);
  } catch {
    return false;
  }
}

// Never clear part of a word if a new keystroke extended the proposed cut.
export function hasDraftPrefix(value: string, prefix: string): boolean {
  return !!prefix.trim() && value.startsWith(prefix) && (
    value.length === prefix.length || /\s/.test(value[prefix.length]) || /[\s.!?;…。！？]$/.test(prefix)
  );
}
