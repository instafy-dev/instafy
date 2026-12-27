import { describe, expect, it } from "vitest";
import { resolveContinuousTypingRoute as resolve } from "../continuousTypingRoute";

const agents = ["octo", "QA_2", "front-end"];
const mention = { kind: "hold", reason: "mention" };
const ambiguous = { kind: "hold", reason: "ambiguous" };
const target = { kind: "hold", reason: "target" };

describe("continuous typing routing", () => {
  it("keeps a single enabled agent as the implicit target", () => {
    expect(resolve("show logs", ["Octo"])).toEqual({
      kind: "route", source: "single", agentHandle: "octo", start: 0, end: 9, nextStart: null,
    });
    expect(resolve("@OCTO check it", ["octo"])).toMatchObject({
      kind: "route", source: "mention", agentHandle: "octo", start: 6,
    });
    expect(resolve("@QA_2 check it", ["octo"])).toEqual(mention);
  });

  it("prefers the exact enabled name over any earlier target, retaining casing and offsets", () => {
    const value = "  @Front-End   Check the 🐙 icon.  ";
    const route = resolve(value, agents, "octo");
    expect(route).toMatchObject({
      kind: "route", source: "mention", agentHandle: "front-end", nextStart: null,
    });
    if (route.kind !== "route") throw new Error("Missing route");
    expect(value.slice(route.start, route.end)).toBe("Check the 🐙 icon.");
    expect(value.slice(0, route.end)).toBe(value.trimEnd());
  });

  it.each(["", "  ", "@", "@o", "@OcTo", "@octo  ", "@front-", "@octo Show logs then @Q"])(
    "waits for a complete handle, space and request in '%s'",
    value => expect(resolve(value, agents)).toEqual({ kind: "wait" }),
  );

  it.each([
    "@ghost show logs", "@qa show logs", "@octo: run tests", "@octo, run tests", "@octo\tshow tests",
    "@octo\nrun tests", "@octo run tests then @ghost inspect", "@qa_2 find help@octo.com",
    "make it like alice@octo", "make it like @octo.com", "@octo send it to user@example.com",
    "＠octo do it", "(@octo) do it", "@@octo do it", "@octo run then @front-end email me@home",
  ])("holds unknown, malformed or embedded addresses in '%s'", value => {
    expect(resolve(value, agents, "qa_2")).toEqual(mention);
  });

  it.each([
    "@octo @qa_2 review it", "@octo and @qa_2 review it", "@octo please @qa_2 help",
    "@octo ask @qa_2 to review", "@octo add @qa_2 to the list",
    "@octo check this. @qa_2 and @front-end discuss", "@octo check this. @qa_2 @octo discuss",
  ])("rejects ambiguous direct recipients anywhere in '%s'", value => {
    expect(resolve(value, agents, "qa_2")).toEqual(ambiguous);
  });

  it.each([[], ["octo", "OCTO"], ["octo", "bad name"], ["octo", ""]].map(handles => ({ handles })))(
    "rejects an empty or ambiguous roster %#",
    ({ handles }) => expect(resolve("@octo test this", handles)).toEqual(ambiguous),
  );

  it.each([" then ", " and then ", " also ", " and ", " next ", ". ", "? ", "! ", "; "])(
    "caps the first request before a separate agent after '%s'",
    separator => {
      const prefix = "  @Octo check the 🐙 icon";
      const next = "@qa_2 check the sidebar then @front-end test mobile";
      const value = prefix + separator + next;
      const route = resolve(value, agents);
      expect(route).toMatchObject({ kind: "route", agentHandle: "octo", nextStart: value.indexOf("@qa_2") });
      if (route.kind !== "route" || route.nextStart === null) throw new Error("Missing next target");
      expect(value.slice(0, route.end)).toBe(prefix + separator.trim().replace(/[a-z ]/g, ""));
      expect(value.slice(route.nextStart)).toBe(next);
      expect(resolve(value.slice(route.nextStart), agents)).toMatchObject({
        kind: "route", agentHandle: "qa_2", nextStart: next.indexOf("@front-end"),
      });
    },
  );

  it.each([
    "make it blue", "Can you check them?", "then do the same for mobile", "also change its title",
    "actually make it smaller", "No, I meant the sidebar", "continue", "try again", "What about that?",
    "explain how that woudl keep teh composer compact in one sentnce", "then explain why it works",
    "make it two words", "do the same with 5 pages",
  ])("uses a recent enabled agent for the follow-up '%s'", value => {
    expect(resolve(value, agents, "QA_2")).toMatchObject({
      kind: "route", source: "followup", agentHandle: "qa_2",
    });
    expect(resolve(value, agents)).toEqual(target);
    expect(resolve(value, agents, "removed")).toEqual(target);
  });

  it.each([
    "show the logs", "then inspect the build", "fix the sidebar then make it blue",
    "write a new test for this button", "who is online?", "make a new tab. @octo check this",
    "explain how a composer works", "explain how the headline relates to that city",
  ])("asks for an explicit name instead of guessing for '%s'", value => {
    expect(resolve(value, agents, "qa_2")).toEqual(target);
  });

  it("keeps an implicit follow-up separate from a later explicit request", () => {
    const value = "make it blue then @octo review the layout";
    expect(resolve(value, agents, "qa_2")).toEqual({
      kind: "route", source: "followup", agentHandle: "qa_2",
      start: 0, end: "make it blue".length, nextStart: value.indexOf("@octo"),
    });
  });
});

describe("continuous typing with enabled agent profiles", () => {
  const design = { handle: "Lark", displayName: "Designer", description: "UI designer for mobile apps." };
  const data = { handle: "birch", displayName: "Data", description: "I specialize in PostgreSQL and database performance." };
  const roster = [design, data, { handle: "general", description: "Can help with any project." }];

  it("keeps coordinated quantities in the addressed request without borrowing a recipient", () => {
    const body = "wiht 7 rows and 3 nulls give me teh nonnull coutn digits only";
    const value = "  @Birch   " + body;
    expect(resolve(value, roster, "general")).toEqual({
      kind: "route", source: "mention", agentHandle: "birch",
      start: value.indexOf(body), end: value.length, nextStart: null,
    });
    expect(resolve(body, roster, "birch")).toEqual(target);
    expect(resolve("7 rows and 3 nulls", roster)).toEqual(target);
    expect(resolve("@birch check 7 rows and maybe another table", roster)).toEqual(ambiguous);
  });

  it.each([
    ["@birch wiht 7 rows and 3 nulls give me teh nonnull coutn digits only", "birch"],
    ["explain how that woudl keep teh composer compact in one sentnce", "general"],
  ])("keeps a second recipient's text out of '%s' as it is typed", (first, agentHandle) => {
    for (const [separator, next] of [[" then ", "@lark choose a font"], [" and ", "designer can you pick a font"]]) {
      for (let i = 0; i <= next.length; i++) {
        const value = first + separator + next.slice(0, i);
        const route = resolve(value, roster, "general");
        if (route.kind === "route") {
          expect(route.agentHandle).toBe(agentHandle);
          expect(value.slice(0, route.end)).toBe(first);
        }
      }
      expect(resolve(first + separator + next, roster, "general")).toMatchObject({
        kind: "route", agentHandle, end: first.length, nextStart: first.length + separator.length,
      });
    }
    expect(resolve(first + " then @missing do this", roster, "general")).toEqual(mention);
    expect(resolve(first + ", designer please choose a font", roster, "general")).toEqual(ambiguous);
  });

  it("does not mistake an agent's name for a second quantity", () => {
    const profiles = [...roster, { handle: "three", displayName: "3 Degrees" }];
    const first = "@birch check 7 rows";
    const next = "3  Degrees, please design a button";
    for (let i = 1; i <= next.length; i++) {
      const route = resolve(first + " and " + next.slice(0, i), profiles);
      if (route.kind === "route") expect(route.end).toBe(first.length);
    }
    expect(resolve(first + " and " + next, profiles)).toMatchObject({ kind: "route", end: first.length });
  });

  it.each([
    ["suggest a sidebar layout", "lark"],
    ["Could you change the button color", "lark"],
    ["write a SQL query for orders", "birch"],
    ["please optimize the database schema", "birch"],
  ])("routes '%s' by specialty without using roster order or recency", (value, agentHandle) => {
    for (const profiles of [roster, [...roster].reverse()]) {
      expect(resolve(value, profiles, "general")).toEqual({
        kind: "route", source: "intent", agentHandle, start: 0, end: value.length, nextStart: null,
      });
    }
  });

  it("uses other role titles or handles and exact natural addresses for custom specialties", () => {
    const profiles = [
      { handle: "river", displayName: "Marine Biologist" },
      { handle: "test-lead", displayName: "QA Engineer" },
      { handle: "backend" },
    ];
    for (const [value, agentHandle] of [
      ["Marine Biologist can you identify this fish", "river"],
      ["hey river, please identify this fish", "river"],
      ["write unit tests for checkout", "test-lead"],
      ["add an API endpoint for orders", "backend"],
    ]) {
      expect(resolve(value, profiles)).toMatchObject({ kind: "route", source: "intent", agentHandle });
    }
    expect(resolve("Designer can you review this SQL", roster)).toMatchObject({ agentHandle: "lark" });
    expect(resolve("marine can you identify this fish", profiles)).toEqual(target);
    expect(resolve("designer can you review this", [...roster, { handle: "other", displayName: "Designer" }])).toEqual(ambiguous);
  });

  it("respects explicit addresses, solo chats and corrections even when a different specialty matches", () => {
    expect(resolve("@lark write the SQL query", roster, "general")).toMatchObject({
      kind: "route", agentHandle: "lark", source: "mention", start: 6,
    });
    expect(resolve("design a button then explain SQL", [data])).toMatchObject({
      kind: "route", agentHandle: "birch", source: "single", nextStart: null,
    });
    for (const value of ["make it look like a button", "No, I meant the button", "actually change its CSS"]) {
      expect(resolve(value, roster, "birch")).toMatchObject({ source: "followup", agentHandle: "birch" });
      expect(resolve(value, roster)).toEqual(target);
      expect(resolve(value, roster, "removed")).toEqual(target);
    }
  });

  it("holds overlapping specialties, incidental descriptions and generic names", () => {
    const value = "design a button";
    expect(resolve(value, [...roster, { handle: "frontend-dev" }], "lark")).toEqual(ambiguous);
    expect(resolve(value, [data, { handle: "other", description: "Ask someone else for UI help." }])).toEqual(target);
    expect(resolve(value, [data, { handle: "other", description: "Not a UI specialist." }])).toEqual(target);
    expect(resolve(value, [data, { handle: "other", description: "Ask our UI designer for help." }])).toEqual(target);
    expect(resolve(value, [data, { handle: "other", description: "I am a senior UI designer." }])).toMatchObject({
      agentHandle: "other",
    });
    expect(resolve("everyone can you make a button", [design, { handle: "everyone" }])).toEqual(target);
    const octo = { handle: "octo", displayName: "Octo", description: "General Instafy assistant." };
    expect(resolve("design a button", [octo, data], "octo")).toEqual(target);
    expect(resolve("write a title", [octo, design], "octo")).toEqual(target);
    expect(resolve("write a SQL query", [octo, data], "octo")).toMatchObject({ agentHandle: "birch" });
  });

  it.each([
    "give me three options", "write a poem about SQL", "explain the term called CSS",
    "do not change the sidebar", "design a button without SQL", "compare the database schema to the UI",
    "write a SQL query or make a button", "review the sidebar then maybe the database",
    "show me the database then @unknown do this", "add an email field for me@company.com",
    "write a test for a button", "write a title for a database", "change the sidebar and database",
    "change the button then designer", "write a SQL query then inspect",
  ])("holds ambiguous or unsafe drafts in '%s'", value => {
    expect(resolve(value, roster, "lark")).toMatchObject({ kind: "hold" });
  });

  it.each([
    ["@general write a title and subtitle", "general"],
    ["@general make the sidebar and button", "general"],
    ["design a sidebar and button", "lark"],
    ["design the next button", "lark"],
    ["suggest colors for the sidebar", "lark"],
  ])("keeps a single instruction together in '%s'", (value, agentHandle) => {
    expect(resolve(value, roster)).toMatchObject({ kind: "route", agentHandle, end: value.length, nextStart: null });
  });

  it.each([
    ["  suggest a 🐙 sidebar layout", " then ", "write a SQL query", "lark", "birch"],
    ["make the button larger", " and then ", "@general write the copy", "lark", "general"],
    ["  @general   improve the logo", " also ", "write a SQL query", "general", "birch"],
    ["no i meant a larger icon.", " ", "write a SQL query", "general", "birch"],
    ["explain SQL", " and ", "designer can you suggest colors", "birch", "lark"],
    ["@general write a title and subtitle", " then ", "designer can you improve the CSS", "general", "lark"],
    ["@lark explain this SQL", " then ", "optimize the database schema", "lark", "birch"],
  ])("isolates each draft in '%s%s%s'", (first, separator, second, agent, nextAgent) => {
    const value = first + separator + second;
    const route = resolve(value, roster, "general");
    if (route.kind !== "route" || route.nextStart === null) throw new Error("Missing first route");
    expect(route.agentHandle).toBe(agent);
    expect(value.slice(route.start, route.end)).toBe(first.trim().replace(/^@\S+ +/, ""));
    expect(value.slice(0, route.end)).toBe(first);
    expect(value.slice(route.nextStart)).toBe(second);
    expect(resolve(value.slice(route.nextStart), roster, agent)).toMatchObject({ agentHandle: nextAgent });
  });

  it("does not use later instructions to select a recipient or expose another draft while typing", () => {
    expect(resolve("give me a name then write a SQL query", roster)).toEqual(target);
    const first = "suggest a button label";
    const suffix = " then write a SQL query then @general help";
    for (let i = 5; i <= suffix.length; i++) {
      const value = first + suffix.slice(0, i);
      const route = resolve(value, roster);
      if (route.kind === "route") {
        expect(route.agentHandle).toBe("lark");
        expect(value.slice(route.start, route.end)).toBe(first);
      }
    }
    expect(resolve(first + suffix, roster)).toMatchObject({
      kind: "route", agentHandle: "lark", nextStart: first.length + " then ".length,
    });
  });

  it("keeps a second natural address private from the first keystroke", () => {
    const first = "@general design a button";
    const suffix = " and designer can you pick a font";
    for (let i = 5; i <= suffix.length; i++) {
      const route = resolve(first + suffix.slice(0, i), roster);
      if (route.kind === "route") expect(route.end).toBe(first.length);
    }
  });

  it.each([
    "@general designer please pick a font",
    "@general explain the logo, birch can you review SQL",
    "@general explain the logo then actually birch can you review SQL",
    "@general review this no I meant designer please check the sidebar",
    "make it smaller now birch, could you write a query",
    "suggest a button label Designer would you check the copy",
    "hey designer, please make a button birch will you check the schema",
    "No, I meant the sidebar, data can you review SQL then @general make a list",
  ])("holds an embedded natural address in '%s' until its boundary is clear", value => {
    expect(resolve(value, roster, "general")).toEqual(ambiguous);
  });

  it("recognizes incomplete cues, exact multi-word names and leading explicit overrides", () => {
    const profiles = [...roster, { handle: "dune", displayName: "Story Editor" }];
    const first = "@general review the title, Story Editor, ";
    const rest = "can you check the copy";
    for (let i = 1; i <= rest.length; i++) {
      expect(resolve(first + rest.slice(0, i), profiles)).toEqual(ambiguous);
    }
    expect(resolve("Story Editor, can you check the copy", profiles)).toMatchObject({
      kind: "route", agentHandle: "dune",
    });
    expect(resolve("@general could you check the SQL query", profiles)).toMatchObject({
      kind: "route", agentHandle: "general", source: "mention",
    });
    expect(resolve("@general explain what metadata can tell us", profiles)).toMatchObject({
      kind: "route", agentHandle: "general", source: "mention",
    });
  });
});
