// Lightweight check for the source AndroidManifest.xml before Gradle sync.
// Read declarations in place. Skipping entire comments keeps disabled tags
// out of the results without joining pieces of markup across a comment.
export function androidLocationPermissionErrors(manifest) {
  const declarations = [];
  for (const [, tag] of manifest.matchAll(/<!--[\s\S]*?-->|(<uses-permission(?:-sdk-\d+)?\s[^>]*>)/g)) {
    if (!tag) continue;
    const name = /\sandroid:name\s*=\s*["']android\.permission\.(\w+)["']/.exec(tag)?.[1];
    if (name) declarations.push({ name, tag });
  }

  const errors = [];
  // The WebView asks for both foreground permissions together on Android 12+.
  for (const name of ["ACCESS_COARSE_LOCATION", "ACCESS_FINE_LOCATION"]) {
    const entries = declarations.filter(entry => entry.name === name);
    if (entries.length !== 1 || /android:maxSdkVersion|tools:node/.test(entries[0].tag)) {
      errors.push(`must declare ${name} once without an SDK cap`);
    }
  }
  if (declarations.some(entry => entry.name === "ACCESS_BACKGROUND_LOCATION")) {
    errors.push("must keep location access foreground-only");
  }
  return errors;
}
