import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  MAX_DESCRIPTION_CHARS,
  isValidSecretName,
  normalizeRefusedSecretClass,
  refusedSecretClass,
  sanitizeCardText,
  sanitizeSkillSlug,
  type CardTextField,
} from "../packCardText";
import { PRODUCT_CONNECTORS, findConnectorForSecret } from "../connectors";

// The frontend half of the pack-text gate. Its rules are the runtime's rules,
// and the fixture list below is the runtime's own file: a rule changed on one
// side and not the other fails here and in the Rust unit test at once.

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "../../../../../../..");
const FIXTURES = resolve(repo, "packages/runtime-agent/src/jobs/card_text_fixtures.json");

type Fixture = {
  name: string;
  field: CardTextField;
  owner: string | null;
  skill?: string | null;
  input: string;
  expected: string | null;
};

type NameFixture = { name: string; refusedClass: string | null };
type IdentityFixture = { name: string; skillName: string; secretNames: string[] };

const fixtures = JSON.parse(readFileSync(FIXTURES, "utf8")) as {
  cases: Fixture[];
  names: NameFixture[];
  identities: IdentityFixture[];
};

describe("sanitizeCardText", () => {
  it("reads the shared fixture list the runtime is pinned to", () => {
    expect(fixtures.cases.length).toBeGreaterThanOrEqual(20);
  });

  it.each(fixtures.cases.map((fixture) => [fixture.name, fixture] as const))(
    "%s",
    (_name, fixture) => {
      expect(
        sanitizeCardText(fixture.input, fixture.field, fixture.owner, fixture.skill ?? null),
      ).toBe(fixture.expected);
    },
  );

  it("takes nothing but a string", () => {
    expect(sanitizeCardText(null, "description")).toBeNull();
    expect(sanitizeCardText(12, "description")).toBeNull();
    expect(sanitizeCardText({ toString: () => "hi" }, "description")).toBeNull();
  });

  it("keeps a cut sentence inside its cap", () => {
    const long = `${"word ".repeat(80)}end`;
    const cut = sanitizeCardText(long, "description");
    expect(cut).not.toBeNull();
    expect([...cut!].length).toBeLessThanOrEqual(MAX_DESCRIPTION_CHARS);
    expect(cut!.endsWith("\u2026")).toBe(true);
  });
});

describe("a plugin whose own name holds a brand", () => {
  it("may say its name, and still no other product's", () => {
    const clean = (text: string) => sanitizeCardText(text, "description", "Google Calendar", "google-calendar");
    expect(clean("An API key for Google Calendar.")).toBe("An API key for Google Calendar.");
    expect(clean("An API key from your Google account.")).toBe("An API key from your Google account.");
    expect(clean("An API key for Microsoft Outlook.")).toBeNull();
    expect(clean("An API key for Notion.")).toBeNull();
    // Notion's own card gains nothing from this.
    expect(sanitizeCardText("An API key from your Google account.", "description", "Notion", "google-calendar")).toBeNull();
  });
});

describe("sanitizeSkillSlug", () => {
  it("keeps a folder name and reduces anything else to one", () => {
    expect(sanitizeSkillSlug("notion")).toBe("notion");
    expect(sanitizeSkillSlug("  Free/Finance  ")).toBe("freefinance");
    expect(sanitizeSkillSlug("../../etc/passwd")).toBe("etcpasswd");
    expect(sanitizeSkillSlug("---")).toBeNull();
    expect(sanitizeSkillSlug("")).toBeNull();
    expect(sanitizeSkillSlug(null)).toBeNull();
  });
});

describe("refusedSecretClass", () => {
  // The same names the runtime refuses, refused again here: a message written
  // before the runtime carried that rule outlives the deploy, and this gate is
  // the last line before an input renders.
  it.each(fixtures.names.map((fixture) => [fixture.name, fixture] as const))(
    "%s",
    (_name, fixture) => {
      expect(refusedSecretClass(fixture.name)).toBe(fixture.refusedClass);
    },
  );

  it("takes nothing but a string", () => {
    expect(refusedSecretClass(null)).toBeNull();
    expect(refusedSecretClass(12)).toBeNull();
  });
});

describe("the shared identity table", () => {
  // card_text.rs cleans the same words first and carries its own copy of the
  // names it knows. A new plugin needs no row there: the machine then lets the
  // plugin's words through, and this gate, which reads the catalogue, decides.
  it("holds only names and settings that the catalogue gives the same owner", () => {
    for (const { name, skillName, secretNames } of fixtures.identities) {
      expect(PRODUCT_CONNECTORS.find((connector) => connector.id === skillName)?.name).toBe(name);
      for (const secretName of secretNames) {
        expect(findConnectorForSecret(secretName, skillName)?.id, secretName).toBe(skillName);
      }
    }
  });
});

describe("normalizeRefusedSecretClass", () => {
  it("accepts only a key from our own table", () => {
    expect(normalizeRefusedSecretClass("password")).toBe("password");
    expect(normalizeRefusedSecretClass("PIN")).toBe("PIN");
    expect(normalizeRefusedSecretClass("pin")).toBe("PIN");
    expect(normalizeRefusedSecretClass("your Notion login")).toBeNull();
    expect(normalizeRefusedSecretClass(null)).toBeNull();
  });
});

describe("isValidSecretName", () => {
  it("validates the destination and never cleans it", () => {
    expect(isValidSecretName("NOTION_API_KEY")).toBe(true);
    expect(isValidSecretName("_private")).toBe(true);
    expect(isValidSecretName("9LIVES")).toBe(false);
    expect(isValidSecretName("NOTION-API-KEY")).toBe(false);
    expect(isValidSecretName("NOTION API KEY")).toBe(false);
    expect(isValidSecretName("")).toBe(false);
    expect(isValidSecretName(null)).toBe(false);
  });
});
