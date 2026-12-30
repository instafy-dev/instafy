import type { ComponentType } from "react";
import { pluginAuth, type ConnectorAuth } from "@instafy/sdk/plugin-auth";
import { Cube, CubeScan, Discord, Github, Puzzle } from "iconoir-react";
import { buildSkillImportMessage } from "../../../conversations/skillCommands";
import pluginList from "../../../plugins/pluginList.json";
import { FreeFinanceMark, NotionMark, SlackMark } from "./connectorMarks";

export type { ConnectorAuth };

// The static, first-party, build-time Connect list. What a plugin is, from its
// version to what it can change, comes from the plugin's own small file:
// scripts/plugins.mjs writes it into pluginList.json. How Connect shows it
// (name, mark, category, search words) is chosen here. Never fetched, never
// merged with server data, never editable from the UI.

// Section order in the browse sheet. Only categories with at least one
// connector render.
export const CONNECTOR_CATEGORIES = [
  { id: "chat", label: "Chat and community" },
  { id: "docs", label: "Docs and notes" },
  { id: "code", label: "Code" },
  { id: "finance", label: "Finance and bookkeeping" },
  { id: "design", label: "3D models" },
  // Empty today, and invisible because the sheet drops a section with no
  // rows. "email" is the landing slot for the first mail pack, which needs a
  // third-party OAuth broker in the controller before it can be written at
  // all: a project secret is a flat environment string with no refresh or
  // expiry, so a token that must rotate would look fine at setup and die
  // later. "files" waits on a pack in the same way.
  { id: "email", label: "Email and calendar" },
  { id: "files", label: "Files" },
] as const;

export type ConnectorCategoryId = (typeof CONNECTOR_CATEGORIES)[number]["id"];

// The browse sheet's "Popular" row shows at most this many marks.
export const FEATURED_CONNECTOR_LIMIT = 8;

type ConnectorBase = {
  /** Chip, row and menu-row id, and testId suffix: connect-chip-<id>, connect-row-<id>. */
  id: string;
  /** Chip and menu-row label, and sheet title: "Connect <name>". */
  name: string;
  mark: ComponentType<{ className?: string; "aria-hidden"?: boolean | "true" }>;
};

type ProductConnectorBase = ConnectorBase & {
  category: ConnectorCategoryId;
  /**
   * Curated, not measured: a featured connector sits in the sheet's "Popular"
   * row, in the composer's Connect rows and, once it is available, as a chip
   * on the getting-started card. Nothing counts installs or usage.
   */
  featured: boolean;
  /** Lowercase search terms matched by filterConnectors, next to the name. */
  keywords: readonly string[];
  /** Websites whose links in a chat wear this mark, subdomains included. */
  linkHosts?: readonly string[];
  /** Short muted meta shown on the row when the tool serves one market. */
  region?: string;
};

/** A plugin's row in pluginList.json: what its own small file says at `commit`. */
export type ListedPlugin = {
  /** "owner/repo", and the plugin's folder in it. */
  repo: string;
  path: string;
  commit: string;
  version: string;
  description: string;
  license: string;
  /** Its main script, relative to its folder. Only its presence is checked. */
  entry?: string;
  /** The settings its setup asks for. */
  settings: readonly string[];
  /** What it can change outside the space, by its own word. Nothing enforces it. */
  writes: readonly string[];
  /** Older commits that people may have added it from. */
  earlier: readonly string[];
};

export type SkillConnector = ProductConnectorBase & {
  /** Reviewed by Studio and Desktop. A pack or model cannot choose a login method. */
  auth?: ConnectorAuth;
  /** Specific phrases or file suffixes that warrant offering setup at Send. */
  offer?: { phrases: readonly string[]; extensions?: readonly string[] };
  kind: "skill";
  /** Its name, and its folder's name under .agents/skills. */
  skillName: string;
  /** Import URL: its folder at the listed commit. */
  source: string;
  /** Approved setting names for setup card identity. The skill supplies the explanatory text. */
  secretNames: readonly string[];
  plugin: ListedPlugin;
};

/**
 * A tool whose plugin does not exist yet. It is listed only in the Connect
 * sheet, greyed with a "Soon" Badge and never pressable; the card chips and the
 * composer rows leave it out, so every entry a first-run card offers leads
 * somewhere. When the missing piece is platform machinery rather than the
 * plugin's folder, the tool is not in this file at all.
 */
export type SoonConnector = ProductConnectorBase & {
  kind: "soon";
  secretNames: readonly string[];
};

/**
 * Routes to the existing GitHub import and device-login flow rather than a
 * skill import: it installs nothing, so it never carries the installation glyph.
 */
export type GithubConnector = ProductConnectorBase & {
  kind: "github";
  auth: Extract<ConnectorAuth, { kind: "oauth" }>;
};

export type ProductConnector = SkillConnector | SoonConnector | GithubConnector;

/** "Import custom skill": the sheet's footer action, never a row or a chip. */
export type OtherConnector = ConnectorBase & { kind: "other" };

export type Connector = ProductConnector | OtherConnector;

function pluginSource({ repo, path }: ListedPlugin, ref: string): string {
  return `https://github.com/${repo}/tree/${ref}/${path}`;
}

const reviewedAuth: Readonly<Partial<Record<string, ConnectorAuth>>> = pluginAuth;

/** What the list knows about a plugin. An arbitrary import never supplies an install target or branding. */
function plugin(name: keyof typeof pluginList.plugins) {
  const listed: ListedPlugin = pluginList.plugins[name];
  const auth = reviewedAuth[name];
  return {
    id: name, kind: "skill" as const, skillName: name, plugin: listed,
    source: pluginSource(listed, listed.commit), secretNames: listed.settings,
    auth: auth?.kind === "apiKey" && !listed.settings.includes(auth.setting) ? undefined : auth,
  };
}

export const CUSTOM_SKILL_IMPORT: OtherConnector = {
  id: "other", name: "Import custom skill", mark: Puzzle, kind: "other",
};

export const GITHUB_CONNECTOR: GithubConnector = {
  id: "github",
  name: "GitHub",
  mark: Github,
  kind: "github",
  auth: pluginAuth.github,
  category: "code",
  featured: true,
  keywords: ["repo", "git", "code", "pull request"],
  linkHosts: ["github.com"],
};

export const CONNECTORS: readonly Connector[] = [
  {
    id: "slack",
    name: "Slack",
    mark: SlackMark,
    kind: "soon",
    category: "chat",
    featured: true,
    keywords: ["chat", "team", "messages"],
    linkHosts: ["slack.com"],
    secretNames: ["SLACK_BOT_TOKEN"],
  },
  // The card and Popular row both follow this order.
  {
    ...plugin("notion"),
    name: "Notion",
    mark: NotionMark,
    category: "docs",
    featured: true,
    keywords: ["notes", "docs", "wiki", "database"],
    linkHosts: ["notion.so", "notion.com"],
  },
  GITHUB_CONNECTOR,
  {
    id: "discord",
    name: "Discord",
    mark: Discord,
    kind: "soon",
    category: "chat",
    featured: true,
    keywords: ["chat", "community", "server"],
    linkHosts: ["discord.com"],
    secretNames: ["DISCORD_BOT_TOKEN"],
  },
  {
    ...plugin("freefinance"),
    name: "FreeFinance",
    mark: FreeFinanceMark,
    category: "finance",
    featured: true,
    region: "Austria",
    keywords: ["bookkeeping", "accounting", "buchhaltung", "invoices", "uva"],
    linkHosts: ["freefinance.at"],
  },
  {
    ...plugin("instafy-ar"),
    name: "Instafy AR",
    offer: { phrases: ["in augmented reality", "create an ar model"] },
    mark: CubeScan,
    category: "design",
    featured: false,
    keywords: ["ar", "augmented reality", "3d", "glb", "usdz", "model", "scan", "measure"],
  },
  {
    ...plugin("instafy-spatial"),
    name: "Instafy Spatial",
    offer: {
      phrases: [
        "room scan", "scanned room", "scan of my room", "scan of a room", "room i scanned",
        "scanned my room", "scanned my living room", "scan of my apartment", "scanned my apartment",
        "gaussian splat", "gaussian splatting", "gaussian ply", "try some furniture", "place furniture in my room",
      ],
      extensions: ["spz", "splat"],
    },
    mark: Cube,
    category: "design",
    featured: false,
    keywords: ["room scan", "gaussian splat", "spz", "ply", "furniture", "layout", "3d", "spark", "guided tour", "exhibit"],
  },
  CUSTOM_SKILL_IMPORT,
];

export function isProductConnector(connector: Connector): connector is ProductConnector {
  return connector.kind !== "other";
}

/** Every product connector in list order; the paste link is not one. */
export const PRODUCT_CONNECTORS: readonly ProductConnector[] = CONNECTORS.filter(isProductConnector);
export const SKILL_CONNECTORS: readonly SkillConnector[] = PRODUCT_CONNECTORS.filter(entry => entry.kind === "skill");

/** True when the connector can be selected today. */
export function isConnectorAvailable(connector: Connector): boolean {
  return connector.kind !== "soon";
}

/** Every curated entry in list order, "soon" ones included. */
export const FEATURED_CONNECTORS: readonly ProductConnector[] = PRODUCT_CONNECTORS.filter(
  (connector) => connector.featured,
);

/**
 * Featured entries that can be selected today: the sheet's "Popular" row
 * (which hides itself while fewer than two are available) and the composer's
 * Connect rows, which fall back to "Browse all tools" alone when this is empty.
 */
export const AVAILABLE_FEATURED_CONNECTORS: readonly ProductConnector[] =
  FEATURED_CONNECTORS.filter(isConnectorAvailable);

/**
 * The card's own cap, measured rather than inherited from the sheet's
 * FEATURED_CONNECTOR_LIMIT. With the shipped chip (mark, name, gap-1.5,
 * px-2.5) and the trailing "More tools" link, a 390 px phone gives the step
 * 340 px and wraps at 27 px a line: five chips plus the link measure 60 px
 * (two lines) and six measure 92 px (three), while desktop holds five on one
 * 27 px line. Five is therefore the largest row that stays at two lines on a
 * phone, which is the height the card can spend on tools. Everything past it
 * lives behind "More tools" in the categorised, searchable sheet.
 */
export const CARD_CHIP_LIMIT = 5;

/**
 * The getting-started card's chip row: every featured tool that can be picked
 * today, in list order, capped at CARD_CHIP_LIMIT. GitHub is one of them now
 * that the card no longer carries its own import button; its chip opens the
 * same repo import and device login as before. A "soon" entry is not here at
 * all: the sheet lists it with a Soon Badge, which is where a tool that leads
 * nowhere belongs.
 */
export const CARD_TOOL_CONNECTORS: readonly ProductConnector[] =
  AVAILABLE_FEATURED_CONNECTORS.slice(0, CARD_CHIP_LIMIT);

/**
 * The same row for a member without write access: only the entries whose
 * press sends nothing into the conversation. A repo import opens a form and
 * writes files; a skill chip ends at the sheet's Connect button, which sends
 * the import line, so it is dropped rather than offered and refused.
 */
export const CARD_READ_ONLY_TOOL_CONNECTORS: readonly ProductConnector[] =
  CARD_TOOL_CONNECTORS.filter((connector) => connector.kind === "github");

/** Repository import has no durable installed state in this space. */
export function isConnectorInstalled(connector: ProductConnector, names: ReadonlySet<string>): boolean {
  return connector.kind === "skill" && names.has(connector.skillName);
}

export function connectorCategoryLabel(id: ConnectorCategoryId): string {
  return CONNECTOR_CATEGORIES.find((category) => category.id === id)?.label ?? id;
}

/**
 * Case-insensitive substring match over name, keywords, category label and
 * region. An empty (or whitespace) query returns every product connector.
 */
export function filterConnectors(query: string): ProductConnector[] {
  const needle = query.trim().toLowerCase();
  if (!needle) {
    return [...PRODUCT_CONNECTORS];
  }
  return PRODUCT_CONNECTORS.filter((connector) => {
    const haystack = [
      connector.name,
      ...connector.keywords,
      connectorCategoryLabel(connector.category),
      connector.region ?? "",
    ];
    return haystack.some((term) => term.toLowerCase().includes(needle));
  });
}

/**
 * The connector a secret request wears the name and mark of. Identity only: it
 * returns the catalogue entry and nothing else, because every word on the card
 * now comes from the pack that asked.
 *
 * The request is untrusted, so resolution needs a key we curate. The variable
 * name must be one this entry declares in `secretNames`, and when the request
 * also names a skill folder, that slug must be this entry's own `id`.
 * Both must agree or the card goes generic. Keying on the slug alone would let
 * any pack claim `skill: "notion"` and wear Notion's mark; keying on the name
 * alone is the status quo, and requiring both costs nothing.
 *
 * Returns null for a name no first-party connector declares, and for one that
 * several do when the request names no folder. The card then falls back to its
 * own generic chrome and the Key glyph.
 */
export function findConnectorForSecret(
  secretName: string | null | undefined,
  skillSlug?: string | null,
): ProductConnector | null {
  const needle = (secretName ?? "").trim().toUpperCase();
  if (!needle) {
    return null;
  }
  const slug = (skillSlug ?? "").trim().toLowerCase();
  const owners = PRODUCT_CONNECTORS.filter(
    (entry) => entry.kind !== "github" && entry.secretNames.includes(needle) && (!slug || slug === entry.id),
  );
  return owners.length === 1 ? owners[0] : null;
}

/** Only reviewed pins can have sent an approved setup request. */
export function pinnedConnectorSources(listed: ListedPlugin) {
  return [listed.commit, ...listed.earlier].map(ref => pluginSource(listed, ref));
}

/**
 * The first-party connector a `/skills import` line installs, for naming a
 * chat or an untitled space after it. Keyed on the import URL alone: a
 * `--name notion` is chosen by whoever wrote the line, so a link to any other
 * pack could otherwise borrow Notion's name. Chats keep the line they were
 * opened with, so every commit Connect ever listed counts, and so does `main`,
 * which Connect sent before it listed commits.
 */
export function findConnectorForSkillImport(source: string): SkillConnector | null {
  const wanted = source.trim().replace(/\/+$/, "").toLowerCase();
  return SKILL_CONNECTORS.find(({ plugin: listed }) =>
    [pluginSource(listed, "main"), ...pinnedConnectorSources(listed)].some(source => source.toLowerCase() === wanted),
  ) ?? null;
}

export function buildConnectorImportMessage(connector: SkillConnector): string {
  return buildSkillImportMessage({
    source: connector.source,
    skillName: connector.skillName,
    overwrite: false,
    start: true,
  });
}

// Declared capabilities are informational, not an access boundary.
export function accessLine({ plugin }: SkillConnector): string {
  // The file lists them as "Add text to a page", "Create a page".
  const writes = new Intl.ListFormat("en-GB").format(
    plugin.writes.map((write) => write.charAt(0).toLowerCase() + write.slice(1)),
  );
  const outside = writes
    ? `Outside this space, it can ${writes}. Its guide says to ask you first, but Instafy doesn\u2019t enforce that.`
    : "It isn\u2019t meant to change anything outside this space.";
  return `${outside} It runs with the same access as the agent that uses it, including every key saved for that agent.`;
}
