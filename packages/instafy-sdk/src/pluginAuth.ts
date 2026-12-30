export type PluginKeyAuth = {
  kind: "apiKey";
  setting: string;
  /** Exact HTTPS URL of the settings page. No credentials, port, query or fragment. */
  setupUrl: string;
  /** Public identifying prefix, never a secret or a pattern supplied by the page. */
  prefix: string;
  /** Optional same-origin return path and visible action required after the login challenge. */
  signedInPath?: string;
  signedInControl?: string;
};

export type ConnectorAuth = PluginKeyAuth | { kind: "oauth"; provider: "github" };

// Reviewed build-time bindings. Runtime messages and downloaded skills cannot
// extend the controller's OAuth providers or choose a source for key transfer.
export const pluginAuth = {
  github: { kind: "oauth", provider: "github" },
  notion: {
    kind: "apiKey",
    setting: "NOTION_API_KEY",
    setupUrl: "https://app.notion.com/developers/connections",
    prefix: "ntn_",
    signedInPath: "/developers/connections",
    signedInControl: "New connection",
  },
} as const satisfies Record<string, ConnectorAuth>;

export function pluginKeyAuth(setupUrl: string): PluginKeyAuth | undefined {
  const values: ConnectorAuth[] = Object.values(pluginAuth);
  return values.find((binding): binding is PluginKeyAuth =>
    binding.kind === "apiKey" && binding.setupUrl === setupUrl);
}

/** A declaration can narrow the signal or change the path, never add a site. */
export function signInReturnUrl(setupUrl: string) {
  const path = pluginKeyAuth(setupUrl)?.signedInPath;
  if (!path) return setupUrl;
  const site = new URL(setupUrl);
  site.pathname = path;
  return site.href;
}
