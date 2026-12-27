/** Encode image URLs at the rendering boundary, including local upload previews.
 * Keep existing percent escapes intact so signed URLs and escaped paths still work.
 */
export function normalizeIdentityImageSrc(value: string | null | undefined): string | null {
  const src = value?.trim();
  if (!src || !/^(?:https?:\/\/|blob:|data:image\/|\/)/i.test(src)) return null;
  try {
    return encodeURI(src)
      // IPv6 hosts need literal brackets, including in local blob previews.
      .replace(/^((?:blob:)?(?:https?:)?\/\/)%5B([a-f0-9:.]+)%5D/i, "$1[$2]")
      .replace(/%25([\da-f]{2})/gi, "%$1");
  } catch {
    return null;
  }
}
