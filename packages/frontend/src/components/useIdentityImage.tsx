import { useState } from "react";
import { normalizeIdentityImageSrc } from "../utils/identityImageSrc";

/** Each caller owns its fallback. A broken photo must not hide a replacement. */
export function useIdentityImage(url: string | null | undefined, alt = "") {
  const [failed, setFailed] = useState<string | null>(null);
  const src = normalizeIdentityImageSrc(url);
  if (!src || src === failed) return null;
  return <img key={src} src={src} alt={alt} draggable={false} decoding="async"
    className="h-full w-full object-cover" onError={() => setFailed(src)} />;
}
