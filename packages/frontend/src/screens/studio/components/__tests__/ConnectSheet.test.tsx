// @vitest-environment jsdom

import type { ControllerRuntimeSkillPack } from "../../../../services/runtimeController/runtimes";
import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import type { ToolSetupBlocker } from "../chatInputAiIntent";
import { ConnectSheet, POPULAR_MIN_AVAILABLE } from "../ConnectSheet";
import { routeConnectorSelection } from "../connectorRouting";
import {
  AVAILABLE_FEATURED_CONNECTORS,
  CONNECTOR_CATEGORIES,
  CONNECTORS,
  PRODUCT_CONNECTORS,
  SKILL_CONNECTORS,
  isConnectorAvailable,
  type Connector,
  type SkillConnector,
} from "../connectors";
import { useConnectSheetState, type ConnectSheetState } from "../useConnectSheetState";
import type { ConnectorSkillState } from "../useInstalledSkillNames";

// Escaped so the first-run copy gate, which reads this file, does not find
// the character it is here to forbid.
const EM_DASH = "\u2014";

// Notion is published, so its row and Popular mark can be pressed.
// Slack and Discord are still "soon" (their packs are not published); the
// confirm-stage copy tests use a made-up Slack plugin, so a real plugin that
// changes what it says about itself changes no test.
const notion = SKILL_CONNECTORS.find((entry) => entry.id === "notion")!;
const slack: SkillConnector = {
  ...notion,
  id: "slack",
  name: "Slack",
  skillName: "slack",
  plugin: {
    repo: "instafy-dev/skills",
    path: "packs/team/.agents/skills/slack",
    commit: "a".repeat(40),
    version: "1.4.0",
    description: "Read and answer in your Slack channels.",
    license: "MIT",
    entry: "slack.mjs",
    capabilities: { api: true },
    connector: { name: "Slack", category: "chat", keywords: ["team"] },
    settings: ["SLACK_BOT_TOKEN"],
    writes: ["Post a message", "Add a reaction"],
    earlier: [],
  },
};
const SOON = PRODUCT_CONNECTORS.filter((entry) => !isConnectorAvailable(entry));

type HarnessSpies = {
  onConnect: Mock;
  onUpdate: Mock;
  onSetUpAgain: Mock;
  onManageSkills: Mock;
  onChooseAi: Mock;
  onRetry: Mock;
  onClose: Mock;
  openImportModal: Mock;
  beginGithubImport: Mock;
  onStateChange: Mock;
};

function spies(): HarnessSpies {
  return {
    onConnect: vi.fn(),
    onUpdate: vi.fn(),
    onSetUpAgain: vi.fn(),
    onManageSkills: vi.fn(),
    onChooseAi: vi.fn(),
    onRetry: vi.fn(),
    onClose: vi.fn(),
    openImportModal: vi.fn(),
    beginGithubImport: vi.fn(),
    onStateChange: vi.fn(),
  };
}

// The harness wires the sheet exactly like ChatPanel: one state hook, one
// router for every choice. `initial` picks the stage the sheet opens in; a new `openKey`
// opens it again on the same instance (what a chip or menu row does).
function Harness({
  initial,
  offer,
  openKey,
  skillStates = new Map<string, ConnectorSkillState>(),
  checkingSkills = false,
  setupBlocker,
  includedPacks,
  pending = false,
  spies: s,
}: {
  initial: "browse" | SkillConnector | null;
  offer?: { text: string; onSendOnly: () => void };
  openKey: number;
  skillStates?: ReadonlyMap<string, ConnectorSkillState>;
  checkingSkills?: boolean;
  setupBlocker?: ToolSetupBlocker | null;
  includedPacks?: ControllerRuntimeSkillPack[];
  pending?: boolean;
  spies: HarnessSpies;
}) {
  const sheet = useConnectSheetState();
  const { openBrowse, openConfirm, close, back, state } = sheet;
  useEffect(() => {
    if (initial === null) {
      return;
    }
    if (initial === "browse") {
      openBrowse();
    } else {
      openConfirm(initial);
    }
  }, [initial, openKey, openBrowse, openConfirm]);
  useEffect(() => {
    s.onStateChange(state);
  }, [s, state]);

  const route = (connector: Connector) =>
    routeConnectorSelection(connector, {
      openConfirm,
      leaveSheet: close,
      openImportModal: s.openImportModal,
      beginGithubImport: s.beginGithubImport,
    });

  return (
    <>
      {/* Stand-ins for a published skill's row (and a soon one) reaching the router. */}
      <button type="button" data-testid="harness-route-available" onClick={() => route(slack)} />
      <button type="button" data-testid="harness-route-soon" onClick={() => route(SOON[0]!)} />
    <ConnectSheet
      isOpen={state !== null}
      offer={offer}
      stage={state?.stage ?? "browse"}
      target={state?.target ?? null}
      showBack={state?.openedFromBrowse ?? false}
      skillStates={skillStates}
      checkingSkills={checkingSkills}
      setupBlocker={setupBlocker}
      includedPacks={includedPacks}
      onManageSkills={s.onManageSkills}
      onChooseAi={s.onChooseAi}
      onRetry={s.onRetry}
      pending={pending}
      onSelect={route}
      onBack={back}
      onConnect={s.onConnect}
      onUpdate={s.onUpdate}
      onSetUpAgain={s.onSetUpAgain}
      onClose={() => {
        s.onClose();
        close();
      }}
    />
    </>
  );
}

function query<T extends HTMLElement>(selector: string): T | null {
  return document.body.querySelector<T>(selector);
}

function queryAll<T extends HTMLElement>(selector: string): T[] {
  return Array.from(document.body.querySelectorAll<T>(selector));
}

// The text a screen reader names a control by: visible text with aria-hidden
// subtrees (the marks, one of which is an SVG monogram) left out.
function accessibleText(element: Element | null): string {
  if (!element) {
    return "";
  }
  const parts: string[] = [];
  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      parts.push(node.textContent?.trim() ?? "");
      return;
    }
    if (node instanceof Element && node.getAttribute("aria-hidden") === "true") {
      return;
    }
    node.childNodes.forEach(walk);
  };
  walk(element);
  return parts.filter(Boolean).join(" ");
}

function lastState(s: HarnessSpies): ConnectSheetState | null {
  const calls = s.onStateChange.mock.calls;
  return (calls[calls.length - 1]?.[0] as ConnectSheetState | null | undefined) ?? null;
}

async function typeQuery(value: string) {
  const input = query<HTMLInputElement>('[data-testid="connect-search"]')!;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function pressEscape() {
  const dialog = query<HTMLElement>('[role="dialog"]')!;
  await act(async () => {
    dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    dialog.dispatchEvent(new KeyboardEvent("keyup", { key: "Escape", bubbles: true }));
  });
}

describe("ConnectSheet", () => {
  let container: HTMLDivElement;
  let root: Root;
  const originalMatchMedia = window.matchMedia;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    document.body.innerHTML = "";
    window.matchMedia = originalMatchMedia;
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
    vi.clearAllMocks();
  });

  let openKey = 0;
  async function render(props: Omit<Parameters<typeof Harness>[0], "openKey">) {
    openKey += 1;
    await act(async () => {
      root.render(<Harness {...props} openKey={openKey} />);
    });
  }

  it("keeps a trailing upload visible outside the scrollable question and preserves the exact draft", async () => {
    const spatial = CONNECTORS.find((c): c is SkillConnector => c.kind === "skill" && c.id === "instafy-spatial")!;
    const path = "`uploads/Apartment-abc98765.spz`";
    const text = "Show a table in my room. ".repeat(30) + "\n" + path;
    await render({ initial: spatial, spies: spies(), offer: { text, onSendOnly: vi.fn() } });
    const draft = query<HTMLElement>('[data-testid="connect-draft"]')!;
    expect(draft.textContent).toBe(text);
    expect(draft.querySelector(".overflow-y-auto")?.textContent).not.toContain(path);
    expect(draft.querySelector("code")?.textContent?.trim()).toBe(path);
  });

  it("shows a proposed draft and distinguishes consent from sending only the message", async () => {
    const s = spies();
    const spatial = CONNECTORS.find((c): c is SkillConnector => c.kind === "skill" && c.id === "instafy-spatial")!;
    const offer = { text: "Open my room scan", onSendOnly: vi.fn() };
    await render({ initial: spatial, spies: s, offer });
    expect(accessibleText(query('[data-testid="connect-draft"]'))).toContain(offer.text);
    expect(accessibleText(query('[data-testid="connect-confirm-submit"]'))).toBe("Connect and send");
    expect(s.onConnect).not.toHaveBeenCalled();
    await act(async () => query<HTMLElement>('[data-testid="connect-send-only"]')!.click());
    expect(offer.onSendOnly).toHaveBeenCalledOnce();
    expect(s.onConnect).not.toHaveBeenCalled();
    await act(async () => query<HTMLElement>('[data-testid="connect-confirm-submit"]')!.click());
    expect(s.onConnect).toHaveBeenCalledWith(spatial);
  });

  it.each(["installed", "changed", "update"] as const)(
    "offers only the draft if checking the space finds a %s copy", async state => {
      const s = spies();
      const spatial = CONNECTORS.find((c): c is SkillConnector => c.kind === "skill" && c.id === "instafy-spatial")!;
      const offer = { text: "Open my room scan", onSendOnly: vi.fn() };
      await render({ initial: spatial, spies: s, offer, skillStates: new Map([[spatial.skillName, state]]) });
      expect(query('[role="dialog"]')?.getAttribute("aria-label")).toBe("Instafy Spatial is already installed");
      expect(accessibleText(query('[data-testid="connect-confirm-install-line"]'))).toContain("without changing");
      expect(query('[data-testid="connect-confirm-submit"]')).toBeNull();
      expect(query('[data-testid="connect-confirm-set-up-again"]')).toBeNull();
      await act(async () => query<HTMLElement>('[data-testid="connect-send-only"]')!.click());
      expect(offer.onSendOnly).toHaveBeenCalledOnce();
      expect(s.onUpdate).not.toHaveBeenCalled();
      expect(s.onConnect).not.toHaveBeenCalled();
    },
  );

  describe("browse stage", () => {
    it("renders the search box, the Popular row of the two available tools, and every category in order", async () => {
      const s = spies();
      await render({ initial: "browse", spies: s });

      expect(query('[role="dialog"]')?.getAttribute("aria-label")).toBe("Connect a tool");
      const search = query<HTMLInputElement>('[data-testid="connect-search"]');
      expect(search?.getAttribute("placeholder")).toBe("Search tools");
      expect(search?.value).toBe("");

      // Popular shows only tools that can be selected today, and only once
      // there are at least two of them: Notion, then GitHub and FreeFinance,
      // in list order, which is the named-product-first rule the card row
      // reads too.
      expect(AVAILABLE_FEATURED_CONNECTORS.map((entry) => entry.id)).toEqual([
        "notion",
        "github",
        "freefinance",
      ]);
      // The catalogue sits close to the threshold, so assert the row is not
      // one un-featured entry away from disappearing without a test noticing.
      expect(AVAILABLE_FEATURED_CONNECTORS.length).toBeGreaterThanOrEqual(POPULAR_MIN_AVAILABLE);
      expect(query('[data-testid="connect-popular"]')).not.toBeNull();
      expect(query("#connect-popular-label")?.textContent).toBe("Popular");
      expect(
        queryAll<HTMLButtonElement>('[data-testid="connect-popular-row"] [data-testid^="connect-popular-"]').map(
          (mark) => mark.dataset.testid,
        ),
      ).toEqual([
        "connect-popular-notion",
        "connect-popular-github",
        "connect-popular-freefinance",
      ]);
      expect(query('[data-testid="connect-popular-slack"]')).toBeNull();
      expect(query('[data-testid="connect-popular-discord"]')).toBeNull();

      // Categories: only the ones with entries, in CONNECTOR_CATEGORIES order,
      // each with one row per connector in list order.
      // Groups, not landmarks: a dialog full of named regions clutters the
      // screen-reader landmark list.
      const sections = queryAll<HTMLElement>('[data-testid^="connect-category-"]').filter(
        (element) => element.getAttribute("role") === "group",
      );
      const rendered = sections.map((section) => ({
        id: section.dataset.testid,
        label: section.querySelector("p")?.textContent,
        rows: Array.from(section.querySelectorAll<HTMLElement>("button")).map((row) => row.dataset.testid),
      }));
      expect(rendered).toEqual(
        CONNECTOR_CATEGORIES.map(({ id, label }) => ({
          id: `connect-category-${id}`,
          label,
          rows: PRODUCT_CONNECTORS.filter((entry) => entry.category === id).map((entry) => `connect-row-${entry.id}`),
        })).filter(({ rows }) => rows.length > 0),
      );
      expect(document.body.textContent).not.toContain("Files");
      expect(query('[data-testid="connect-row-other"]')).toBeNull();

      // Rows: mark plus name, then the meta. A soon row is disabled (the
      // Button's disabled opacity greys it; the name keeps the primary tone,
      // as on the chip and menu row) and its meta is the Soon Badge in place
      // of the region.
      expect(SOON.map((entry) => entry.id)).toEqual(["slack", "discord"]);
      const slack = query<HTMLButtonElement>('[data-testid="connect-row-slack"]')!;
      expect(slack.querySelectorAll("svg")).toHaveLength(1);
      // The mark is aria-hidden; the row reads as the name plus the meta.
      expect(slack.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
      expect(slack.querySelectorAll("span span")[0]?.textContent).toBe("Slack");
      expect(slack.disabled).toBe(true);
      expect(query('[data-testid="connect-row-slack-meta"]')?.textContent).toBe("Soon");
      // No aria-label: the visible text names the row, meta included.
      expect(slack.getAttribute("aria-label")).toBeNull();
      expect(accessibleText(slack)).toBe("Slack Soon");
      // Meta takes the Badge's neutral tone (slate-700 on slate-100), not
      // subtle (slate-400): its small text needs the contrast.
      expect(query('[data-testid="connect-row-slack-meta"]')?.className).toContain("text-slate-700");
      expect(query('[data-testid="connect-row-slack-meta"]')?.className).toContain("rounded-full");
      // A published pack is selectable and shows its region as the meta.
      const freefinance = query<HTMLButtonElement>('[data-testid="connect-row-freefinance"]')!;
      expect(freefinance.disabled).toBe(false);
      expect(query('[data-testid="connect-row-freefinance-meta"]')?.textContent).toBe("Austria");
      expect(accessibleText(freefinance)).toBe("FreeFinance Austria");
      for (const { id } of SOON) {
        const row = query<HTMLButtonElement>(`[data-testid="connect-row-${id}"]`)!;
        expect(row.disabled).toBe(true);
        expect(row.getAttribute("data-disabled")).toBe("true");
        expect(row.className).toContain("data-[disabled]:opacity-60");
        expect(row.querySelectorAll("span span")[0]?.className).not.toContain("text-slate-600");
        expect(row.querySelectorAll("span span")[0]?.className).toContain("text-midnight");
        expect(query(`[data-testid="connect-row-${id}-meta"]`)?.textContent).toBe("Soon");
        // Hover reads "Coming soon" from the list item: the disabled Button
        // has pointer-events none, so the pointer lands on the item.
        expect(row.parentElement?.getAttribute("title")).toBe("Coming soon");
      }
      const github = query<HTMLButtonElement>('[data-testid="connect-row-github"]')!;
      expect(github.disabled).toBe(false);
      expect(github.parentElement?.getAttribute("title")).toBeNull();
      expect(github.querySelectorAll("span span")[0]?.className).not.toContain("text-slate-600");
      expect(query('[data-testid="connect-row-github-meta"]')).toBeNull();
      expect(github.textContent).toBe("GitHub");
      // A published skill without a region: selectable, name only, no Badge.
      const notionRow = query<HTMLButtonElement>('[data-testid="connect-row-notion"]')!;
      expect(notionRow.disabled).toBe(false);
      expect(notionRow.parentElement?.getAttribute("title")).toBeNull();
      expect(query('[data-testid="connect-row-notion-meta"]')).toBeNull();
      expect(notionRow.textContent).toBe("Notion");
      expect(accessibleText(notionRow)).toBe("Notion");
      expect(query<HTMLButtonElement>('[data-testid="connect-row-slack"]')?.textContent).toBe("SlackSoon");
      expect(document.body.textContent).not.toContain("please");
      // Both stage footers share the header's hairline token.
      expect(query('[data-testid="connect-paste-link"]')?.parentElement?.className).toContain(
        "dark:border-[color:var(--color-studio-dark-divider)]",
      );

      // Footer: the paste link and Cancel; no sending control anywhere.
      expect(query('[data-testid="connect-paste-link"]')?.textContent).toBe("Import custom skill");
      expect(query('[data-testid="connect-browse-cancel"]')?.textContent).toBe("Cancel");
      expect(query('[data-testid="connect-confirm-submit"]')).toBeNull();
      expect(query('[data-testid="connect-confirm-stage"]')).toBeNull();
      expect(query('[data-testid="connect-confirm-back"]')).toBeNull();
      expect(document.body.textContent).not.toContain(EM_DASH);
      expect(document.body.textContent).not.toContain("!");
      expect(s.onConnect).not.toHaveBeenCalled();
    });

    it("keeps a soon row soon even when its skill folder is installed", async () => {
      // An installed folder does not make an unpublished pack selectable: the
      // Soon Badge wins over the installed meta and the row stays disabled.
      const s = spies();
      await render({
        initial: "browse",
        skillStates: new Map([["freefinance", "installed"], ["slack", "installed"], ["notion", "installed"]]),
        spies: s,
      });

      expect(query('[data-testid="connect-row-freefinance-meta"]')?.textContent).toBe("Installed");
      expect(query('[data-testid="connect-row-slack-meta"]')?.textContent).toBe("Soon");
      const slackRow = query<HTMLButtonElement>('[data-testid="connect-row-slack"]');
      expect(slackRow?.disabled).toBe(true);
      expect(slackRow?.getAttribute("aria-label")).toBeNull();
      expect(accessibleText(slackRow)).toBe("Slack Soon");
      // A published skill's installed folder reads as installed and stays selectable.
      expect(query('[data-testid="connect-row-notion-meta"]')?.textContent).toBe("Installed");
      expect(query<HTMLButtonElement>('[data-testid="connect-row-notion"]')?.disabled).toBe(false);
      expect(query('[data-testid="connect-row-github-meta"]')).toBeNull();
    });

    it("never reaches the confirm stage from a soon row, pressed or routed", async () => {
      const s = spies();
      await render({ initial: "browse", spies: s });

      const slackRow = query<HTMLButtonElement>('[data-testid="connect-row-slack"]')!;
      await act(async () => slackRow.click());
      await act(async () => {
        slackRow.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
        slackRow.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
        slackRow.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
        slackRow.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", bubbles: true }));
      });
      expect(lastState(s)?.stage).toBe("browse");
      expect(query('[data-testid="connect-confirm-stage"]')).toBeNull();
      expect(query('[data-testid="connect-browse-stage"]')).not.toBeNull();

      // Even a soon connector handed straight to the router goes nowhere.
      await act(async () => query<HTMLButtonElement>('[data-testid="harness-route-soon"]')?.click());
      expect(lastState(s)).toEqual({ stage: "browse", target: null, openedFromBrowse: false });
      expect(query('[data-testid="connect-confirm-stage"]')).toBeNull();
      expect(query('[data-testid="connect-confirm-submit"]')).toBeNull();
      expect(s.onConnect).not.toHaveBeenCalled();
      expect(s.beginGithubImport).not.toHaveBeenCalled();
      expect(s.openImportModal).not.toHaveBeenCalled();
      expect(s.onClose).not.toHaveBeenCalled();
    });

    it("filters rows by the query, listing soon tools greyed and hiding empty categories", async () => {
      const s = spies();
      await render({ initial: "browse", spies: s });

      await typeQuery("buch");
      // Typing hides the Popular row.
      expect(query('[data-testid="connect-popular"]')).toBeNull();
      expect(query('[data-testid="connect-popular-notion"]')).toBeNull();
      expect(queryAll('[data-testid^="connect-popular-"]')).toHaveLength(0);
      const sections = queryAll<HTMLElement>('[data-testid^="connect-category-"]').filter(
        (element) => element.getAttribute("role") === "group",
      );
      expect(sections.map((section) => section.dataset.testid)).toEqual(["connect-category-finance"]);
      const freefinance = query<HTMLButtonElement>('[data-testid="connect-row-freefinance"]');
      expect(freefinance).not.toBeNull();
      expect(freefinance?.disabled).toBe(false);
      expect(query('[data-testid="connect-row-freefinance-meta"]')?.textContent).toBe("Austria");
      expect(query('[data-testid="connect-row-slack"]')).toBeNull();
      expect(query('[data-testid="connect-empty"]')).toBeNull();

      await typeQuery("chat");
      expect(queryAll('[data-testid^="connect-row-"]').filter((el) => el instanceof HTMLButtonElement).map((el) => el.dataset.testid)).toEqual([
        "connect-row-slack",
        "connect-row-discord",
      ]);
      expect(query<HTMLButtonElement>('[data-testid="connect-row-slack"]')?.disabled).toBe(true);
      expect(query('[data-testid="connect-row-slack-meta"]')?.textContent).toBe("Soon");

      await typeQuery("Code");
      expect(queryAll('[data-testid^="connect-row-"]').filter((el) => el instanceof HTMLButtonElement).map((el) => el.dataset.testid)).toEqual([
        "connect-row-github",
      ]);
      expect(query<HTMLButtonElement>('[data-testid="connect-row-github"]')?.disabled).toBe(false);

      // Clearing the query brings every category and the Popular row back.
      await typeQuery("");
      expect(query('[data-testid="connect-popular-row"]')).not.toBeNull();
      expect(query('[data-testid="connect-popular-notion"]')).not.toBeNull();
      expect(query('[data-testid="connect-row-slack"]')).not.toBeNull();
      expect(query('[data-testid="connect-row-freefinance"]')).not.toBeNull();
      expect(s.onConnect).not.toHaveBeenCalled();
    });

    it("finds included skills only while searching and explains how to use them without importing", async () => {
      const s = spies();
      await render({
        initial: "browse", spies: s,
        includedPacks: [
          { name: "interactive-map", title: "Interactive map sites", summary: "Plan a trip.", version: "1" },
          { name: "instafy-blender", title: "Instafy Blender", summary: "Create editable models.", version: "2" },
        ],
      });
      const included = () => query('[data-testid="connect-included"]');
      expect(included()).toBeNull();
      await typeQuery(" MaP ");
      expect(included()?.textContent).toContain("Interactive map sites");
      expect(included()?.textContent).toContain("Ask in chat");
      expect(included()?.querySelector("button")).toBeNull();
      expect(query('[data-testid="connect-empty"]')).toBeNull();
      expect(query('[data-testid="connect-search-status"]')?.textContent).toBe("1 tool");
      await typeQuery("trip map");
      expect(included()?.textContent).toContain("Interactive map sites");
      await typeQuery("editable blender");
      expect(included()?.textContent).toContain("Instafy Blender");
      expect(included()?.textContent).not.toContain("Interactive map sites");
      expect(included()?.querySelector("a, button")).toBeNull();
      await typeQuery("unrelated");
      expect(included()).toBeNull();
      expect(query('[data-testid="connect-empty"]')).not.toBeNull();
      expect(s.onConnect).not.toHaveBeenCalled();
      expect(s.onSetUpAgain).not.toHaveBeenCalled();
    });

    it("keeps an unmatched search in the chooser with explicit custom import available", async () => {
      const s = spies();
      await render({ initial: "browse", spies: s });

      await typeQuery("zzzz");
      expect(query('[data-testid="connect-empty"]')?.textContent).toContain('No available tool matches "zzzz".');
      expect(query('[data-testid="connect-search-all"]')).toBeNull();
      expect(query('[data-testid="connect-categories"]')).toBeNull();
      expect(query('[data-testid="connect-popular"]')).toBeNull();
      expect(query('[data-testid="connect-paste-link"]')?.textContent).toBe("Import custom skill");
      expect(query('[role="dialog"]')).not.toBeNull();
      expect(s.onConnect).not.toHaveBeenCalled();
      expect(s.openImportModal).not.toHaveBeenCalled();

      await act(async () => query<HTMLButtonElement>('[data-testid="connect-paste-link"]')?.click());
      expect(s.openImportModal).toHaveBeenCalledTimes(1);
      expect(query('[role="dialog"]')).toBeNull();
      expect(s.onConnect).not.toHaveBeenCalled();
    });

    it("moves an available skill row to the confirm stage without sending, with Back returning to the kept query", async () => {
      const s = spies();
      await render({ initial: "browse", spies: s });

      await typeQuery("not");
      // The press of a published skill's row: Notion is the shipped one.
      const notionRow = query<HTMLButtonElement>('[data-testid="connect-row-notion"]')!;
      expect(notionRow.disabled).toBe(false);
      await act(async () => notionRow.click());
      expect(lastState(s)).toEqual({ stage: "confirm", target: notion, openedFromBrowse: true });
      expect(query('[role="dialog"]')?.getAttribute("aria-label")).toBe("Connect Notion");
      expect(query('[data-testid="connect-confirm-stage"]')).not.toBeNull();
      expect(query('[data-testid="connect-browse-stage"]')).toBeNull();
      expect(query('[data-testid="connect-confirm-submit"]')).not.toBeNull();
      expect(s.onConnect).not.toHaveBeenCalled();
      expect(s.beginGithubImport).not.toHaveBeenCalled();
      expect(s.openImportModal).not.toHaveBeenCalled();

      // Back is offered only because the confirm stage came from the list.
      const back = query<HTMLButtonElement>('[data-testid="connect-confirm-back"]');
      expect(back?.textContent).toContain("Back");
      await act(async () => back?.click());
      expect(lastState(s)).toEqual({ stage: "browse", target: null, openedFromBrowse: false });
      expect(query('[data-testid="connect-browse-stage"]')).not.toBeNull();
      expect(query<HTMLInputElement>('[data-testid="connect-search"]')?.value).toBe("not");
      expect(query('[data-testid="connect-row-notion"]')).not.toBeNull();
      expect(query('[data-testid="connect-row-slack"]')).toBeNull();
      expect(s.onConnect).not.toHaveBeenCalled();
      expect(s.onClose).not.toHaveBeenCalled();
    });

    it("voices the narrowed count through a polite status line", async () => {
      const s = spies();
      await render({ initial: "browse", spies: s });
      const status = query<HTMLElement>('[data-testid="connect-search-status"]')!;
      expect(status.getAttribute("role")).toBe("status");
      expect(status.getAttribute("aria-live")).toBe("polite");
      expect(status.textContent).toBe("");

      await typeQuery("buch");
      expect(query('[data-testid="connect-search-status"]')?.textContent).toBe("1 tool");
      await typeQuery("chat");
      expect(query('[data-testid="connect-search-status"]')?.textContent).toBe("2 tools");
      await typeQuery("zzzz");
      expect(query('[data-testid="connect-search-status"]')?.textContent).toContain("No available tool matches");
      await typeQuery("   ");
      expect(query('[data-testid="connect-search-status"]')?.textContent).toBe("");
    });

    it("moves focus into the new stage after a row press and after Back, never onto Close", async () => {
      const s = spies();
      await render({ initial: "browse", spies: s });

      await act(async () => query<HTMLButtonElement>('[data-testid="harness-route-available"]')?.click());
      const confirmStage = query<HTMLElement>('[data-testid="connect-confirm-stage"]');
      expect(confirmStage).not.toBeNull();
      expect(confirmStage?.contains(document.activeElement)).toBe(true);
      expect(document.activeElement).not.toBe(query('[aria-label="Close"]'));

      await act(async () => query<HTMLButtonElement>('[data-testid="connect-confirm-back"]')?.click());
      const browseStage = query<HTMLElement>('[data-testid="connect-browse-stage"]');
      expect(browseStage).not.toBeNull();
      expect(browseStage?.contains(document.activeElement)).toBe(true);
      // jsdom has no matchMedia (coarse pointer): the search box stays
      // unfocused so a phone's keyboard does not pop on Back.
      expect(document.activeElement).not.toBe(query('[data-testid="connect-search"]'));
      expect(document.activeElement).not.toBe(query('[aria-label="Close"]'));
      expect(s.onClose).not.toHaveBeenCalled();
      expect(s.onConnect).not.toHaveBeenCalled();
    });

    it("focuses the search box on Back for a fine pointer", async () => {
      const s = spies();
      window.matchMedia = ((mediaQuery: string) =>
        ({ matches: mediaQuery === "(pointer: fine)", media: mediaQuery }) as MediaQueryList) as typeof window.matchMedia;
      await render({ initial: "browse", spies: s });
      await act(async () => query<HTMLButtonElement>('[data-testid="harness-route-available"]')?.click());
      expect(query('[data-testid="connect-confirm-stage"]')?.contains(document.activeElement)).toBe(true);
      await act(async () => query<HTMLButtonElement>('[data-testid="connect-confirm-back"]')?.click());
      expect(document.activeElement).toBe(query('[data-testid="connect-search"]'));
    });

    it("closes and starts the GitHub import flow from the GitHub row", async () => {
      const s = spies();
      await render({ initial: "browse", spies: s });

      await act(async () => query<HTMLButtonElement>('[data-testid="connect-row-github"]')?.click());
      expect(s.beginGithubImport).toHaveBeenCalledTimes(1);
      expect(query('[role="dialog"]')).toBeNull();
      expect(lastState(s)).toBeNull();
      expect(s.onConnect).not.toHaveBeenCalled();
      expect(s.openImportModal).not.toHaveBeenCalled();
    });

    it("closes and opens the import modal from Import custom skill", async () => {
      const s = spies();
      await render({ initial: "browse", spies: s });

      await act(async () => query<HTMLButtonElement>('[data-testid="connect-paste-link"]')?.click());
      expect(s.openImportModal).toHaveBeenCalledTimes(1);
      expect(query('[role="dialog"]')).toBeNull();
      expect(s.onConnect).not.toHaveBeenCalled();
      expect(s.beginGithubImport).not.toHaveBeenCalled();
    });

    it("closes through Cancel, the header Close and Escape without sending", async () => {
      const s = spies();
      await render({ initial: "browse", spies: s });
      await act(async () => query<HTMLButtonElement>('[data-testid="connect-browse-cancel"]')?.click());
      expect(s.onClose).toHaveBeenCalledTimes(1);
      expect(query('[role="dialog"]')).toBeNull();

      await render({ initial: "browse", spies: s });
      await act(async () => query<HTMLButtonElement>('[aria-label="Close"]')?.click());
      expect(s.onClose).toHaveBeenCalledTimes(2);
      expect(query('[role="dialog"]')).toBeNull();

      await render({ initial: "browse", spies: s });
      await pressEscape();
      expect(s.onClose).toHaveBeenCalledTimes(3);
      expect(query('[role="dialog"]')).toBeNull();
      expect(s.onConnect).not.toHaveBeenCalled();
      expect(s.onSetUpAgain).not.toHaveBeenCalled();
    });

    it("focuses the search box only for a fine pointer", async () => {
      const s = spies();
      await render({ initial: "browse", spies: s });
      // jsdom has no matchMedia: a phone-safe default, no keyboard pop.
      expect(document.activeElement).not.toBe(query('[data-testid="connect-search"]'));
      await act(async () => query<HTMLButtonElement>('[data-testid="connect-browse-cancel"]')?.click());

      window.matchMedia = ((mediaQuery: string) =>
        ({ matches: mediaQuery === "(pointer: fine)", media: mediaQuery }) as MediaQueryList) as typeof window.matchMedia;
      await render({ initial: "browse", spies: s });
      expect(document.activeElement).toBe(query('[data-testid="connect-search"]'));
    });

    it("resets the query when the sheet is reopened", async () => {
      const s = spies();
      await render({ initial: "browse", spies: s });
      await typeQuery("buch");
      await act(async () => query<HTMLButtonElement>('[data-testid="connect-browse-cancel"]')?.click());
      expect(query('[role="dialog"]')).toBeNull();

      await render({ initial: "browse", spies: s });
      expect(query<HTMLInputElement>('[data-testid="connect-search"]')?.value).toBe("");
      expect(query('[data-testid="connect-row-slack"]')).not.toBeNull();
    });

    it("shows the Popular row of the available marks, routing Notion to confirm and GitHub to its import", async () => {
      const s = spies();
      await render({ initial: "browse", spies: s });

      // Exactly the available featured marks, in featured order; Slack and
      // Discord stay soon and never reach the row.
      expect(query('[data-testid="connect-popular"]')).not.toBeNull();
      expect(query("#connect-popular-label")?.textContent).toBe("Popular");
      const marks = queryAll<HTMLButtonElement>('[data-testid="connect-popular-row"] [data-testid^="connect-popular-"]');
      expect(marks.map((mark) => mark.dataset.testid)).toEqual([
        "connect-popular-notion",
        "connect-popular-github",
        "connect-popular-freefinance",
      ]);
      expect(query('[data-testid="connect-popular-slack"]')).toBeNull();
      expect(query('[data-testid="connect-popular-discord"]')).toBeNull();
      for (const mark of marks) {
        expect(mark.disabled).toBe(false);
        // Bare marks at the IconButton md size, with the touch floor.
        expect(mark.className).toContain("h-9 w-9");
        expect(mark.className).toContain("pointer-coarse:min-h-11");
        expect(mark.querySelectorAll("svg")).toHaveLength(1);
        expect(mark.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
        // The name lives on the label and the hover title; the button adds
        // no text of its own beside the mark. FreeFinance's placeholder
        // monogram draws "FF" inside its own aria-hidden svg, which is the
        // mark itself and not a label.
        expect(mark.textContent).toBe(mark.querySelector("svg")?.textContent ?? "");
      }
      expect(query<HTMLButtonElement>('[data-testid="connect-popular-github"]')?.getAttribute("aria-label")).toBe("GitHub");
      expect(query<HTMLButtonElement>('[data-testid="connect-popular-notion"]')?.getAttribute("aria-label")).toBe("Notion");
      expect(query<HTMLButtonElement>('[data-testid="connect-popular-notion"]')?.getAttribute("title")).toBe("Notion");

      // Typing hides the row; clearing the query brings it back.
      await typeQuery("git");
      expect(query('[data-testid="connect-popular"]')).toBeNull();
      expect(queryAll('[data-testid^="connect-popular-"]')).toHaveLength(0);
      await typeQuery("");
      expect(query('[data-testid="connect-popular-row"]')).not.toBeNull();
      expect(document.body.textContent).not.toContain(EM_DASH);

      // The Notion mark routes like its row: the confirm stage, with Back,
      // and nothing sent.
      await act(async () => query<HTMLButtonElement>('[data-testid="connect-popular-notion"]')?.click());
      expect(lastState(s)).toEqual({ stage: "confirm", target: notion, openedFromBrowse: true });
      expect(query('[role="dialog"]')?.getAttribute("aria-label")).toBe("Connect Notion");
      expect(query('[data-testid="connect-confirm-stage"]')).not.toBeNull();
      expect(query('[data-testid="connect-confirm-back"]')).not.toBeNull();
      expect(s.onConnect).not.toHaveBeenCalled();
      expect(s.beginGithubImport).not.toHaveBeenCalled();
      expect(s.openImportModal).not.toHaveBeenCalled();
      await act(async () => query<HTMLButtonElement>('[data-testid="connect-confirm-back"]')?.click());
      expect(lastState(s)).toEqual({ stage: "browse", target: null, openedFromBrowse: false });
      expect(query('[data-testid="connect-popular-row"]')).not.toBeNull();

      // The GitHub mark leaves the sheet for the GitHub import flow.
      await act(async () => query<HTMLButtonElement>('[data-testid="connect-popular-github"]')?.click());
      expect(s.beginGithubImport).toHaveBeenCalledTimes(1);
      expect(query('[role="dialog"]')).toBeNull();
      expect(lastState(s)).toBeNull();
      expect(s.onConnect).not.toHaveBeenCalled();
      expect(s.openImportModal).not.toHaveBeenCalled();
      expect(s.onClose).not.toHaveBeenCalled();
    });
  });

  describe("confirm stage", () => {
    it("shows a browser guide without offering a secret or claiming an account is unnecessary", async () => {
      await render({ initial: "browse", spies: spies() });
      await act(async () => query<HTMLButtonElement>('[data-testid="connect-row-gmail"]')!.click());
      expect(query('[data-testid="connect-confirm-needs-line"]')?.textContent).toContain("This device");
      expect(query('[data-testid="connect-confirm-access-line"]')?.textContent).toContain("mark an unread thread as read");
      expect(query('[data-testid="connect-confirm-details"]')?.textContent).not.toContain("Settings it can use");
    });

    it("explains that the 3D skill needs no credentials and changes nothing outside", async () => {
      const ar = SKILL_CONNECTORS.find((entry) => entry.id === "instafy-ar")!;
      const s = spies();
      await render({ initial: ar, spies: s });
      expect(query('[data-testid="connect-confirm-needs-line"]')?.textContent).toBe("No account or API key is required.");
      expect(query('[data-testid="connect-confirm-access-line"]')?.textContent).toBe(
        "It isn\u2019t meant to change anything outside this space. It runs with the same access as the agent that uses it, including every key saved for that agent.",
      );
      expect(query('[data-testid="connect-confirm-details"]')?.textContent).not.toContain("Settings it can use");
      expect(s.onConnect).not.toHaveBeenCalled();
    });

    it("confirms a product without sending until Connect, with no Back when opened from a chip", async () => {
      const s = spies();
      await render({ initial: slack, spies: s });

      expect(lastState(s)).toEqual({ stage: "confirm", target: slack, openedFromBrowse: false });
      expect(query('[role="dialog"]')?.getAttribute("aria-label")).toBe("Connect Slack");
      expect(document.body.textContent).toContain("Connect Slack");
      // Three lines and no fourth: what the person gets and where setup
      // happens, what setup will ask of them, and what the plugin can change
      // and read. The words are the plugin's own, from the exact version that
      // Connect installs, inside our fixed sentences.
      expect(query('[data-testid="connect-confirm-install-line"]')?.textContent).toBe(
        "Read and answer in your Slack channels. Setup runs here, in this chat.",
      );
      expect(query('[data-testid="connect-confirm-needs-line"]')?.textContent).toBe(
        "Setup will ask you for one value from Slack, in a card you paste into. A value you paste there is saved in this space\u2019s Secrets and never goes into a chat message.",
      );
      expect(query('[data-testid="connect-confirm-access-line"]')?.textContent).toBe(
        "Outside this space, it can post a message and add a reaction. Its guide says to ask you first, but Instafy doesn\u2019t enforce that. It runs with the same access as the agent that uses it, including every key saved for that agent.",
      );
      expect(queryAll('[data-testid="connect-confirm-stage"] > p')).toHaveLength(3);
      // No variable name, no repo, no folder before Details is opened: none of
      // them mean anything to someone who has never seen an API key.
      const details = query<HTMLDetailsElement>('[data-testid="connect-confirm-details"]')!;
      expect(details.open).toBe(false);
      expect(details.textContent).toBe(
        "DetailsVersion 1.4.0 from instafy-dev/skills, license MIT. Its files go to .agents/skills/slack.Settings it can use:SLACK_BOT_TOKEN",
      );
      const beforeDetails = document.body.textContent!.replace(details.textContent!, "");
      for (const word of ["SLACK_BOT_TOKEN", "instafy-dev", ".agents/skills"]) {
        expect(beforeDetails).not.toContain(word);
      }
      expect(document.body.textContent).not.toContain("https://");
      expect(query("a[href]")).toBeNull();
      expect(query('[data-testid="connect-confirm-stage"]')!.textContent)
        .not.toMatch(/without asking|never changes|permission|\bsafe|\bsecure|reviewed/i);
      // No list, no search, no Back: this confirm did not come from the browse stage.
      expect(query('[data-testid="connect-browse-stage"]')).toBeNull();
      expect(query('[data-testid="connect-search"]')).toBeNull();
      expect(query('[data-testid="connect-confirm-back"]')).toBeNull();
      expect(query('[data-testid="connect-paste-link"]')).toBeNull();
      expect(s.onConnect).not.toHaveBeenCalled();
      expect(s.onSetUpAgain).not.toHaveBeenCalled();
      expect(document.body.textContent).not.toContain(EM_DASH);

      await act(async () => query<HTMLButtonElement>('[data-testid="connect-confirm-submit"]')?.click());
      expect(s.onConnect).toHaveBeenCalledTimes(1);
      expect(s.onConnect).toHaveBeenCalledWith(slack);
      expect(s.onSetUpAgain).not.toHaveBeenCalled();

      await act(async () => query<HTMLButtonElement>('[data-testid="connect-confirm-cancel"]')?.click());
      expect(s.onClose).toHaveBeenCalledTimes(1);
      expect(query('[role="dialog"]')).toBeNull();
      expect(s.onConnect).toHaveBeenCalledTimes(1);
    });

    it("confirms the shipped Notion entry with its published pack and token", async () => {
      // Real data, not a fixture: the copy reads straight from pluginList.json.
      const s = spies();
      await render({ initial: notion, spies: s });

      expect(query('[role="dialog"]')?.getAttribute("aria-label")).toBe("Connect Notion");
      expect(query('[data-testid="connect-confirm-install-line"]')?.textContent).toBe(
        `${notion.plugin.description} Setup runs here, in this chat.`,
      );
      // What Notion calls the value is the pack's to say, and the pack is not
      // here yet: it says it on the secret card, seconds later, in the setup
      // conversation this sheet starts.
      expect(query('[data-testid="connect-confirm-needs-line"]')?.textContent).toContain("one value from Notion");
      expect(document.body.textContent).not.toContain("Installation access token");
      expect(document.body.textContent).not.toContain("https://");
      expect(document.body.textContent).not.toContain(EM_DASH);

      await act(async () => query<HTMLButtonElement>('[data-testid="connect-confirm-submit"]')?.click());
      expect(s.onConnect).toHaveBeenCalledTimes(1);
      expect(s.onConnect).toHaveBeenCalledWith(notion);
      expect(s.onSetUpAgain).not.toHaveBeenCalled();
    });

    it("offers a private save alongside the manual path when Desktop supports it", async () => {
      vi.stubGlobal("instafyDesktop", { personalBrowserSavePrivateKey: vi.fn() });
      try {
        await render({ initial: notion, spies: spies() });
        expect(query('[data-testid="connect-confirm-needs-line"]')?.textContent).toMatch(/Save key.*paste/);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("says that setup asks for more than one value, and names them only in Details", async () => {
      // Not how many: FreeFinance lists four, and its setup asks for two or three.
      const settings = ["BOT_TOKEN", "SIGNING_SECRET", "TEAM_ID"];
      await render({ initial: { ...slack, plugin: { ...slack.plugin, settings } }, spies: spies() });
      expect(query('[data-testid="connect-confirm-needs-line"]')?.textContent).toBe(
        "Setup will ask you for the values it needs from Slack, one at a time, in a card you paste into. A value you paste there is saved in this space\u2019s Secrets and never goes into a chat message.",
      );
      expect(queryAll('[data-testid="connect-confirm-details"] li').map((item) => item.textContent)).toEqual(settings);
    });

    it("keeps local model setup independent of accounts and websites", async () => {
      const ar = SKILL_CONNECTORS.find((entry) => entry.id === "instafy-ar")!;
      const s = spies();
      await render({ initial: ar, skillStates: new Map([[ar.skillName, "installed"]]), spies: s });
      expect(query('[data-testid="connect-confirm-install-line"]')?.textContent)
        .toBe(`Installed in .agents/skills/instafy-ar. Version ${ar.plugin.version} is up to date. No account or API key is required.`);
      await act(async () => query<HTMLButtonElement>('[data-testid="connect-confirm-set-up-again"]')?.click());
      expect(s.onSetUpAgain).toHaveBeenCalledWith(ar);
      expect(s.onConnect).not.toHaveBeenCalled();
    });

    it.each([["disabled", "Disabled"], ["incomplete", "Incomplete"]] as const)("routes a %s skill to Skills without sending", async (state, label) => {
      const s = spies();
      await render({ initial: "browse", skillStates: new Map([["notion", state]]), spies: s });
      expect(query('[data-testid="connect-row-notion-meta"]')?.textContent).toBe(label);
      await act(async () => query<HTMLButtonElement>('[data-testid="connect-row-notion"]')!.click());
      expect(query('[role="dialog"]')?.getAttribute("aria-label")).toBe(`Notion skill is ${state}`);
      const text = query('[role="dialog"]')?.textContent;
      if (state === "disabled") {
        expect(text).toContain("Turn on Notion");
      } else {
        expect(text).toContain("missing notion.mjs");
        expect(text).toContain("Save a copy");
        expect(text).toContain("Uninstalling removes the whole skill folder");
      }
      expect(query('[data-testid="connect-confirm-set-up-again"]')).toBeNull();
      expect(query('[data-testid="connect-confirm-submit"]')).toBeNull();
      await act(async () => query<HTMLButtonElement>('[data-testid="connect-manage-skills"]')!.click());
      expect(s.onManageSkills).toHaveBeenCalledTimes(1);
      expect(s.onSetUpAgain).not.toHaveBeenCalled();
      expect(s.onConnect).not.toHaveBeenCalled();
    });

    it("offers a retry instead of a second import while the files cannot be checked", async () => {
      const s = spies();
      await render({ initial: notion, checkingSkills: true, spies: s });
      expect(query('[data-testid="connect-confirm-submit"]')).toBeNull();
      await render({ initial: notion, skillStates: new Map([["notion", "unavailable"]]), spies: s });
      expect(query('[role="dialog"]')?.textContent).toContain("Make sure your machine is running");
      expect(query('[role="dialog"]')?.textContent).toContain("reload Studio");
      expect(query('[data-testid="connect-confirm-submit"]')).toBeNull();
      await act(async () => query<HTMLButtonElement>('[data-testid="connect-confirm-retry"]')!.click());
      expect(s.onRetry).toHaveBeenCalledTimes(1);
      expect(s.onConnect).not.toHaveBeenCalled();
    });

    it("protects a folder of existing files until it has been checked again", async () => {
      const s = spies();
      await render({ initial: "browse", skillStates: new Map([["notion", "conflict"]]), spies: s });
      expect(query('[data-testid="connect-row-notion-meta"]')?.textContent).toBe("Check files");
      await act(async () => query<HTMLButtonElement>('[data-testid="connect-row-notion"]')!.click());
      expect(query('[role="dialog"]')?.textContent).toContain(".agents/skills/notion");
      expect(query('[role="dialog"]')?.textContent).toContain("Move the folder somewhere safe");
      expect(query('[data-testid="connect-confirm-submit"]')).toBeNull();
      await act(async () => query<HTMLButtonElement>('[data-testid="connect-confirm-retry"]')!.click());
      expect(s.onRetry).toHaveBeenCalledTimes(1);
      expect(s.onConnect).not.toHaveBeenCalled();
      await render({ initial: notion, skillStates: new Map(), spies: s });
      expect(query('[data-testid="connect-confirm-submit"]')).not.toBeNull();
    });

    it("offers Set up again for an installed skill without claiming account access", async () => {
      const s = spies();
      await render({ initial: slack, skillStates: new Map([["slack", "installed"]]), spies: s });

      expect(query('[role="dialog"]')?.getAttribute("aria-label")).toBe("Slack skill is installed");
      expect(query('[role="dialog"] h2')?.classList.contains("break-words")).toBe(true);
      expect(query('[data-testid="connect-confirm-install-line"]')?.textContent).toBe(
        "Installed in .agents/skills/slack. Version 1.4.0 is up to date. Run setup in chat to check account access.",
      );
      expect(query('[data-testid="connect-confirm-needs-line"]')).toBeNull();
      expect(query('[data-testid="connect-confirm-access-line"]')).toBeNull();
      expect(query('[data-testid="connect-confirm-submit"]')).toBeNull();
      const setUpAgain = query<HTMLButtonElement>('[data-testid="connect-confirm-set-up-again"]');
      expect(setUpAgain?.textContent).toContain("Set up again");

      await act(async () => setUpAgain?.click());
      expect(s.onSetUpAgain).toHaveBeenCalledTimes(1);
      expect(s.onSetUpAgain).toHaveBeenCalledWith(slack);
      expect(s.onConnect).not.toHaveBeenCalled();
    });

    it("offers an update with what the new version can do, and sends only on Update", async () => {
      const s = spies();
      await render({ initial: slack, skillStates: new Map([["slack", "update"]]), spies: s });

      expect(query('[role="dialog"]')?.getAttribute("aria-label")).toBe("Update Slack");
      expect(query('[data-testid="connect-confirm-install-line"]')?.textContent).toBe(
        "Version 1.4.0 replaces the files in .agents/skills/slack. "
          + "What you made with it stays as it is, and so do this space’s Secrets.",
      );
      // The same words as before a first install, so a new ability is not a surprise.
      expect(query('[data-testid="connect-confirm-access-line"]')?.textContent).toContain("post a message and add a reaction");
      expect(query('[data-testid="connect-confirm-details"]')?.textContent).toContain("Version 1.4.0 from instafy-dev/skills");
      // An update asks for nothing: it runs no setup.
      expect(query('[data-testid="connect-confirm-needs-line"]')).toBeNull();

      await act(async () => query<HTMLButtonElement>('[data-testid="connect-confirm-set-up-again"]')!.click());
      expect(s.onSetUpAgain).toHaveBeenCalledExactlyOnceWith(slack);
      expect(s.onUpdate).not.toHaveBeenCalled();
      const update = query<HTMLButtonElement>('[data-testid="connect-confirm-submit"]')!;
      expect(update.textContent).toBe("Update");
      await act(async () => update.click());
      expect(s.onUpdate).toHaveBeenCalledExactlyOnceWith(slack);
      expect(s.onConnect).not.toHaveBeenCalled();
    });

    it("never offers to replace files it does not know", async () => {
      const s = spies();
      await render({ initial: slack, skillStates: new Map([["slack", "changed"]]), spies: s });

      expect(query('[role="dialog"]')?.getAttribute("aria-label")).toBe("Slack skill is installed");
      expect(query('[data-testid="connect-confirm-install-line"]')?.textContent).toBe(
        "Installed in .agents/skills/slack. Studio can’t tell which version it is. Files may be edited, newer or missing, "
          + "so Studio won’t replace them. Run setup in chat to check account access.",
      );
      expect(query('[data-testid="connect-confirm-submit"]')).toBeNull();
      expect(query('[data-testid="connect-confirm-set-up-again"]')).not.toBeNull();
    });

    it.each([["update", "Update available"], ["changed", "Installed"], ["installed", "Installed"]] as const)(
      "names the state of a copy in the list: %s",
      async (state, label) => {
        await render({ initial: "browse", skillStates: new Map([["notion", state]]), spies: spies() });
        expect(query('[data-testid="connect-row-notion-meta"]')?.textContent).toBe(label);
      },
    );

    // Connect sent a line that the controller refused for an agent on Claude
    // Code, and the sheet stayed open and said nothing about it.
    it.each<[string, { state?: ConnectorSkillState; checking?: boolean }]>([
      ["a new tool", {}],
      ["files still being checked", { checking: true }],
      ["files that can't be checked", { state: "unavailable" }],
      ["an installed skill", { state: "installed" }],
      ["an older version", { state: "update" }],
      ["a skill that is turned off", { state: "disabled" }],
    ])("says the agent can't set up tools and leads to its AI instead of sending: %s", async (_name, { state, checking }) => {
      const s = spies();
      await render({
        initial: notion,
        setupBlocker: { handle: "octo", agentName: "Octo", aiLabel: "Claude Code" },
        skillStates: state ? new Map([["notion", state]]) : undefined,
        checkingSkills: checking,
        spies: s,
      });

      expect(query('[role="dialog"]')?.getAttribute("aria-label")).toBe("Connect Notion");
      expect(query('[data-testid="connect-confirm-blocked-line"]')?.textContent).toBe(
        "Octo uses Claude Code, which can’t set up tools yet. Choose another AI for Octo in Your AI, then connect Notion.",
      );
      expect(query('[data-testid="connect-confirm-stage"]')?.textContent).not.toMatch(
        /Setup runs|Installed in|replaces the files|Setup will ask|access as Octo|Checking|Couldn’t check|Turn on/,
      );
      expect(
        queryAll<HTMLButtonElement>('[data-testid="connect-confirm-stage"] button').map((button) => button.textContent?.trim()),
      ).toEqual(["Cancel", "Choose another AI"]);

      await act(async () => query<HTMLButtonElement>('[data-testid="connect-choose-ai"]')?.click());
      expect(s.onChooseAi).toHaveBeenCalledTimes(1);
      expect(s.onConnect).not.toHaveBeenCalled();
      expect(s.onSetUpAgain).not.toHaveBeenCalled();
    });

    it("disables only the sending control while a send is pending", async () => {
      const s = spies();
      await render({ initial: slack, pending: true, spies: s });

      // Pending, not disabled: the control stays in the tab order (so focus,
      // Escape and the Tab cycle survive the send) but ignores presses.
      const submit = query<HTMLButtonElement>('[data-testid="connect-confirm-submit"]');
      expect(submit?.getAttribute("aria-disabled")).toBe("true");
      expect(submit?.disabled).toBe(false);
      // The shared Button draws the pending spinner; the sheet adds none.
      expect(submit?.querySelectorAll(".animate-spin")).toHaveLength(1);
      await act(async () => submit?.click());
      expect(s.onConnect).not.toHaveBeenCalled();

      // Cancel, the header Close and Escape stay live: leaving mid-send is
      // harmless and the flow's toast still reports the outcome.
      const cancel = query<HTMLButtonElement>('[data-testid="connect-confirm-cancel"]');
      const close = query<HTMLButtonElement>('[aria-label="Close"]');
      expect(cancel?.disabled).toBe(false);
      expect(close?.disabled).toBe(false);
      await pressEscape();
      expect(s.onClose).toHaveBeenCalledTimes(1);
      expect(query('[role="dialog"]')).toBeNull();
      expect(s.onConnect).not.toHaveBeenCalled();
    });

    it("closes through Escape and the header Close without sending", async () => {
      const s = spies();
      await render({ initial: slack, spies: s });
      await pressEscape();
      expect(s.onClose).toHaveBeenCalledTimes(1);
      expect(query('[role="dialog"]')).toBeNull();
      expect(s.onConnect).not.toHaveBeenCalled();

      await render({ initial: slack, spies: s });
      await act(async () => query<HTMLButtonElement>('[aria-label="Close"]')?.click());
      expect(s.onClose).toHaveBeenCalledTimes(2);
      expect(query('[role="dialog"]')).toBeNull();
      expect(s.onConnect).not.toHaveBeenCalled();
    });

    it("renders nothing while closed", async () => {
      const s = spies();
      await render({ initial: null, spies: s });
      expect(query('[role="dialog"]')).toBeNull();
      expect(query('[data-testid="connect-confirm-stage"]')).toBeNull();
      expect(query('[data-testid="connect-browse-stage"]')).toBeNull();
      expect(query('[data-testid="connect-confirm-submit"]')).toBeNull();
    });

    it("keeps the full connector union out of the confirm type", () => {
      // Compile-time guard: only SkillConnector reaches target/onConnect.
      const other: Connector = CONNECTORS.find((entry) => entry.id === "other")!;
      expect(other.kind).toBe("other");
      // @ts-expect-error an "other" connector has no source or skillName
      const invalid: SkillConnector = other;
      expect(invalid).toBe(other);
      const github: Connector = CONNECTORS.find((entry) => entry.id === "github")!;
      // @ts-expect-error a GitHub connector has no source or skillName
      const invalidGithub: SkillConnector = github;
      expect(invalidGithub).toBe(github);
    });
  });
});

describe("useConnectSheetState", () => {
  it("only offers Back for a confirm stage reached from the browse stage", async () => {
    // Exercised through the harness: openConfirm from a chip (no browse before
    // it) yields openedFromBrowse false, and back() then closes.
    const s = spies();
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    await act(async () => {
      root.render(<Harness initial={slack} openKey={1} spies={s} />);
    });
    expect(lastState(s)).toEqual({ stage: "confirm", target: slack, openedFromBrowse: false });
    expect(query('[data-testid="connect-confirm-back"]')).toBeNull();
    await act(async () => {
      root.unmount();
    });
    container.remove();
    document.body.innerHTML = "";
  });
});
