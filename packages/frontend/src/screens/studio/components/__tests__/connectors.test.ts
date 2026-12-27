import { describe, expect, it } from "vitest";
import pluginList from "../../../../plugins/pluginList.json";
import {
  AVAILABLE_FEATURED_CONNECTORS,
  CARD_CHIP_LIMIT,
  CARD_READ_ONLY_TOOL_CONNECTORS,
  CARD_TOOL_CONNECTORS,
  CONNECTOR_CATEGORIES,
  CONNECTORS,
  FEATURED_CONNECTOR_LIMIT,
  FEATURED_CONNECTORS,
  PRODUCT_CONNECTORS,
  SKILL_CONNECTORS,
  buildConnectorImportMessage,
  connectorCategoryLabel,
  filterConnectors,
  findConnectorForSecret,
  findConnectorForSkillImport,
  isConnectorAvailable,
  type SkillConnector,
} from "../connectors";

const EM_DASH = "\u2014";

function ids(entries: readonly { id: string }[]): string[] {
  return entries.map((entry) => entry.id);
}

function skill(id: string): SkillConnector {
  return SKILL_CONNECTORS.find((entry) => entry.id === id)!;
}

describe("CONNECTORS", () => {
  it("leads with a named product rather than the repo import and keeps the paste link last", () => {
    // Ordering rule: a product the customer already uses comes first and the
    // developer entry follows. The first-run chip row is the first offer in an
    // empty chat, and leading it with a repo import says "this is for
    // programmers" before any copy can say otherwise.
    expect(ids(CONNECTORS).indexOf("notion")).toBeLessThan(ids(CONNECTORS).indexOf("github"));
    const last = CONNECTORS[CONNECTORS.length - 1]!;
    expect(last.kind).toBe("other");
    expect(last.name).toBe("Import custom skill");
    const github = CONNECTORS.find((entry) => entry.id === "github");
    expect(github?.kind).toBe("github");
    expect(github?.name).toBe("GitHub");
  });

  it("gives every product connector a valid category, keywords and the featured flag", () => {
    const categoryIds = new Set(CONNECTOR_CATEGORIES.map((category) => category.id));
    expect(PRODUCT_CONNECTORS.length).toBeGreaterThan(0);
    for (const entry of PRODUCT_CONNECTORS) {
      expect(categoryIds.has(entry.category)).toBe(true);
      expect(typeof entry.featured).toBe("boolean");
      expect(entry.keywords.length).toBeGreaterThan(0);
      for (const keyword of entry.keywords) {
        expect(keyword).toBe(keyword.toLowerCase().trim());
        expect(keyword.length).toBeGreaterThan(0);
      }
    }
    expect(PRODUCT_CONNECTORS.some((entry) => (entry.id as string) === "other")).toBe(false);
  });

  it("shows every listed plugin once and says about it only what its row says", () => {
    expect(ids(SKILL_CONNECTORS).sort()).toEqual(Object.keys(pluginList.plugins).sort());
    for (const entry of SKILL_CONNECTORS) {
      const row = pluginList.plugins[entry.id as keyof typeof pluginList.plugins];
      expect(entry.plugin).toBe(row);
      expect(entry.secretNames).toBe(row.settings);
      expect(entry.skillName).toBe(entry.id);
    }
  });

  it("adds a plugin from the one commit in its row, never from a branch that moves", () => {
    for (const entry of SKILL_CONNECTORS) {
      const { repo, path, commit } = entry.plugin;
      expect(commit).toMatch(/^[0-9a-f]{40}$/);
      expect(path.split("/").pop()).toBe(entry.id);
      expect(buildConnectorImportMessage(entry)).toBe(
        `/skills import https://github.com/${repo}/tree/${commit}/${path} --name ${entry.id} --start`,
      );
    }
    expect(buildConnectorImportMessage(skill("notion"))).toMatch(
      /^\/skills import https:\/\/github\.com\/instafy-dev\/skills\/tree\/[0-9a-f]{40}\/packs\/team\/\.agents\/skills\/notion --name notion --start$/,
    );
  });

  it("declares the secret names as variable names", () => {
    // Not a word any customer reads: it is the trusted half of the key
    // findConnectorForSecret resolves on.
    const names = PRODUCT_CONNECTORS.flatMap((entry) => (entry.kind === "github" ? [] : entry.secretNames));
    expect(names.filter((name) => !/^[A-Z][A-Z0-9_]*$/.test(name))).toEqual([]);
  });

  it("resolves identity only when the secret name and the skill slug agree", () => {
    // Keying on the slug alone would let any pack claim skill "notion" and
    // wear Notion's mark; keying on the name alone is the status quo.
    expect(findConnectorForSecret("notion_api_key")?.id).toBe("notion");
    expect(findConnectorForSecret("NOTION_API_KEY", "notion")?.id).toBe("notion");
    expect(findConnectorForSecret("NOTION_API_KEY", "attacker")).toBeNull();
    expect(findConnectorForSecret("FREEFINANCE_API_CLIENT_SECRET")?.id).toBe("freefinance");
    expect(findConnectorForSecret("CLOUDFLARE_API_TOKEN")).toBeNull();
    expect(findConnectorForSecret("CLOUDFLARE_API_TOKEN", "notion")).toBeNull();
    expect(findConnectorForSecret("")).toBeNull();
    expect(findConnectorForSecret(null)).toBeNull();
  });

  it("names an import after its plugin for every address Connect ever sent, and no other", () => {
    for (const entry of SKILL_CONNECTORS) {
      const { repo, path, commit, earlier } = entry.plugin;
      for (const ref of ["main", commit, ...earlier]) {
        const source = `https://github.com/${repo}/tree/${ref}/${path}`;
        expect(findConnectorForSkillImport(source)).toBe(entry);
        expect(findConnectorForSkillImport(` ${source.toUpperCase()}/ `)).toBe(entry);
      }
      expect(findConnectorForSkillImport(`https://github.com/${repo}/tree/${"0".repeat(40)}/${path}`)).toBeNull();
      expect(findConnectorForSkillImport(`https://github.com/someone/pack/tree/main/${path}`)).toBeNull();
    }
    expect(findConnectorForSkillImport("https://github.com/instafy-dev/skills/tree/main/packs/bookkeeping")).toBeNull();
  });

  it("keeps the category labels exact and in order", () => {
    expect(CONNECTOR_CATEGORIES.map((category) => [category.id, category.label])).toEqual([
      ["chat", "Chat and community"],
      ["docs", "Docs and notes"],
      ["code", "Code"],
      ["finance", "Finance and bookkeeping"],
      ["design", "3D models"],
      ["email", "Email and calendar"],
      ["files", "Files"],
    ]);
    expect(connectorCategoryLabel("finance")).toBe("Finance and bookkeeping");
  });

  it("caps the curated Popular row at eight and keeps it equal to the featured entries in list order", () => {
    expect(FEATURED_CONNECTOR_LIMIT).toBe(8);
    expect(FEATURED_CONNECTORS.length).toBeLessThanOrEqual(FEATURED_CONNECTOR_LIMIT);
    expect(FEATURED_CONNECTORS).toEqual(PRODUCT_CONNECTORS.filter((entry) => entry.featured));
    expect(ids(FEATURED_CONNECTORS)).toEqual([
      "slack",
      "notion",
      "github",
      "discord",
      "freefinance",
    ]);
  });

  it("greys the tools whose plugin does not exist yet and gives them no address to add", () => {
    // They are listed in the sheet alone, with a "Soon" Badge, and never a
    // chip on the card. A published plugin replaces the entry.
    const soon = CONNECTORS.filter((entry) => !isConnectorAvailable(entry));
    expect(ids(soon)).toEqual(["slack", "discord"]);
    for (const entry of soon) {
      expect(entry.kind).toBe("soon");
      expect("source" in entry).toBe(false);
      expect(Object.keys(pluginList.plugins)).not.toContain(entry.id);
      expect(ids(filterConnectors(entry.name))).toContain(entry.id);
    }
  });

  it("keeps soon entries in the featured list but out of the card row and the available rows", () => {
    // The featured list is the curated set; what the card and the composer
    // rows show is the part of it that can be selected today. A pending pack
    // is named nowhere on the card: the sheet's Soon Badge is its only place.
    expect(ids(FEATURED_CONNECTORS)).toEqual(expect.arrayContaining(["slack", "notion", "discord"]));
    expect(AVAILABLE_FEATURED_CONNECTORS).toEqual(FEATURED_CONNECTORS.filter(isConnectorAvailable));
    // Notion before GitHub: list order, so the card row and the Popular row
    // both lead with a named product rather than "Import a repo".
    expect(ids(AVAILABLE_FEATURED_CONNECTORS)).toEqual(["notion", "github", "freefinance"]);
    expect(ids(AVAILABLE_FEATURED_CONNECTORS)).not.toContain("slack");
    expect(ids(AVAILABLE_FEATURED_CONNECTORS)).not.toContain("discord");
    for (const entry of AVAILABLE_FEATURED_CONNECTORS) {
      expect(entry.featured).toBe(true);
    }
  });

  it("builds the card row from the available featured tools and never exceeds its own cap", () => {
    // The cap is the card's, measured at 390 px, not the sheet's: five chips
    // plus the link hold two lines there, six take three.
    expect(CARD_CHIP_LIMIT).toBe(5);
    expect(CARD_TOOL_CONNECTORS).toEqual(AVAILABLE_FEATURED_CONNECTORS.slice(0, CARD_CHIP_LIMIT));
    expect(CARD_TOOL_CONNECTORS.length).toBeLessThanOrEqual(CARD_CHIP_LIMIT);
    expect(ids(CARD_TOOL_CONNECTORS)).toEqual(["notion", "github", "freefinance"]);
    // However large the catalogue grows, the row cannot: the cap is applied
    // to the list itself, so everything past it lives behind "More tools".
    const grown = [...AVAILABLE_FEATURED_CONNECTORS, ...FEATURED_CONNECTORS, ...PRODUCT_CONNECTORS];
    expect(grown.length).toBeGreaterThan(CARD_CHIP_LIMIT);
    expect(grown.slice(0, CARD_CHIP_LIMIT).length).toBe(CARD_CHIP_LIMIT);
    // Every entry on the card leads somewhere: no disabled chip, ever.
    for (const entry of CARD_TOOL_CONNECTORS) {
      expect(entry.featured).toBe(true);
      expect(isConnectorAvailable(entry)).toBe(true);
    }
  });

  it("leaves a read-only member only the tools whose press sends nothing", () => {
    // A repo import opens a form; a skill chip ends at the sheet's Connect
    // button, which sends the import line, so it is not offered here.
    expect(ids(CARD_READ_ONLY_TOOL_CONNECTORS)).toEqual(["github"]);
    for (const entry of CARD_READ_ONLY_TOOL_CONNECTORS) {
      expect(entry.kind).toBe("github");
      expect(CARD_TOOL_CONNECTORS).toContain(entry);
    }
  });

  it("keeps unpublished tools out of the card row", () => {
    // Slack and Discord have no pack at all, so they stay in the sheet with a
    // Soon Badge. The paste link is never a chip.
    expect(ids(CARD_TOOL_CONNECTORS)).not.toContain("slack");
    expect(ids(CARD_TOOL_CONNECTORS)).not.toContain("discord");
    expect(ids(CARD_TOOL_CONNECTORS)).not.toContain("other");
  });

  it("marks FreeFinance as an Austrian, featured finance tool", () => {
    // Austria-only, but it is one of only three tools that can be connected
    // today and the card row caps at five, so the owner of a bookkeeping
    // workspace reaches it without opening "More tools".
    expect(skill("freefinance")).toMatchObject({ region: "Austria", category: "finance", featured: true });
  });

  it("keeps the paste link and GitHub out of the skill connector shape", () => {
    const other = CONNECTORS.find((entry) => entry.id === "other");
    expect(other?.kind).toBe("other");
    expect("source" in other!).toBe(false);
    expect("skillName" in other!).toBe(false);
    expect("category" in other!).toBe(false);
    const github = CONNECTORS.find((entry) => entry.id === "github");
    expect("source" in github!).toBe(false);
    expect("skillName" in github!).toBe(false);
  });

  it("contains no em-dash in any user-facing connector, category or onboarding string", () => {
    for (const category of CONNECTOR_CATEGORIES) {
      expect(category.label).not.toContain(EM_DASH);
    }
    for (const entry of CONNECTORS) {
      expect(entry.name).not.toContain(EM_DASH);
      if (entry.kind !== "other") {
        expect(entry.region ?? "").not.toContain(EM_DASH);
        for (const keyword of entry.keywords) {
          expect(keyword).not.toContain(EM_DASH);
        }
      }
      if (entry.kind === "skill") {
        expect([entry.plugin.description, ...entry.plugin.writes].join(" ")).not.toContain(EM_DASH);
      }
    }
  });
});

describe("filterConnectors", () => {
  it("returns every product connector for an empty or blank query", () => {
    expect(ids(filterConnectors(""))).toEqual(ids(PRODUCT_CONNECTORS));
    expect(ids(filterConnectors("   "))).toEqual(ids(PRODUCT_CONNECTORS));
    expect(ids(filterConnectors(""))).not.toContain("other");
  });

  it("matches the name case-insensitively and trimmed", () => {
    expect(ids(filterConnectors("slack"))).toEqual(["slack"]);
    expect(ids(filterConnectors("  SLA "))).toEqual(["slack"]);
    expect(ids(filterConnectors("Notion"))).toEqual(["notion"]);
  });

  it("matches a keyword such as buchhaltung", () => {
    expect(ids(filterConnectors("buchhaltung"))).toEqual(["freefinance"]);
    expect(ids(filterConnectors("buch"))).toEqual(["freefinance"]);
    expect(ids(filterConnectors("pull request"))).toEqual(["github"]);
  });

  it("finds the 3D plugins by what people want to do", () => {
    expect(ids(filterConnectors("augmented reality"))).toEqual(["instafy-ar"]);
    expect(ids(filterConnectors("room scan"))).toEqual(["instafy-spatial"]);
    expect(ids(filterConnectors("spark"))).toEqual(["instafy-spatial"]);
    expect(ids(filterConnectors("exhibit"))).toEqual(["instafy-spatial"]);
  });

  it("matches a category label such as Code", () => {
    expect(ids(filterConnectors("Code"))).toEqual(["github"]);
    expect(ids(filterConnectors("bookkeeping"))).toEqual(["freefinance"]);
    expect(ids(filterConnectors("chat"))).toEqual(["slack", "discord"]);
  });

  it("matches a region", () => {
    expect(ids(filterConnectors("austria"))).toEqual(["freefinance"]);
  });

  it("returns nothing for an unknown query", () => {
    expect(filterConnectors("zzzz")).toEqual([]);
    expect(filterConnectors("paste a skill link")).toEqual([]);
  });

  it("is pure and never returns the list it filters", () => {
    const first = filterConnectors("");
    first.pop();
    expect(ids(filterConnectors(""))).toEqual(ids(PRODUCT_CONNECTORS));
  });
});
