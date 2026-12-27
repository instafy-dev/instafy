import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

/**
 * What ChatPanel tells the site cards in its chat (ConversationPreviewContext).
 * ChatPanel is wired to a dozen providers, so mounting it in jsdom is not
 * practical (see chatPanelTurnEngineWiring.test.ts). This assertion reads the
 * source; SitePreviewWake.test.tsx covers what a card does with it.
 *
 * A card heard only of another site: one that was still starting took the
 * place of a file or the Browser the person had opened meanwhile.
 */
const componentsDir = path.dirname(fileURLToPath(import.meta.url)) + "/..";
const chatPanel = fs.readFileSync(path.resolve(componentsDir, "ChatPanel.tsx"), "utf8");

describe("ChatPanel's word to the site cards", () => {
  it("tells them of every view the person chooses, not only of the site on screen", () => {
    const start = chatPanel.indexOf("const previewOpener = useMemo<ConversationPreviewOpener>(() => ({");
    expect(start).toBeGreaterThan(-1);
    const [opener, dependencies] = chatPanel.slice(start, chatPanel.indexOf("]);", start)).split("}), [");
    expect(opener).toContain("visiblePreviewId,");
    expect(opener).toContain("recentViews: surfaces.recentViews,");
    expect(dependencies).toContain("visiblePreviewId, surfaces.recentViews");
  });
});
