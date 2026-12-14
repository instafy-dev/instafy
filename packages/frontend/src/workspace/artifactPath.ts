export function isArtifactPath(path: string) {
  return path.length > 0 && path.length <= 1024 && path.trim() === path &&
    new TextEncoder().encode(path).length <= 1024 &&
    !/[\\:?#\p{Cc}\p{Cf}\u2028\u2029]/u.test(path) &&
    !/(?:^|\/)(?:\.env|id_rsa|id_ed25519|id_ecdsa|\.(?:npmrc|pypirc|netrc|credentials\.json)$)|\.(?:pem|key)$/i.test(path) &&
    path.split("/").every(part => part && !/^\.git\.instafy-hidden-/i.test(part) && !/^(?:\.{1,2}|\.(?:git|bind|instafy)[. ]*)$/i.test(part));
}
