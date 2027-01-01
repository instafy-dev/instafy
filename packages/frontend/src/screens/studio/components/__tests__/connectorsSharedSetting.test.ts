import { describe, expect, it, vi } from "vitest";
import { findConnectorForSecret } from "../connectors";

// Two plugins may ask for the same setting. Here FreeFinance also asks for Notion's.
vi.mock("../../../../plugins/pluginList.json", async (importOriginal) => {
  const { default: list } = await importOriginal<{ default: { plugins: Record<string, { settings: string[] }> } }>();
  const { freefinance } = list.plugins;
  return {
    default: { ...list, plugins: { ...list.plugins, freefinance: { ...freefinance, settings: [...freefinance.settings, "NOTION_API_KEY"] } } },
  };
});

describe("a setting that two plugins ask for", () => {
  it("belongs to the plugin whose folder asks, and to none when no folder is named", () => {
    const freefinance = findConnectorForSecret("NOTION_API_KEY", "freefinance");
    expect(freefinance?.id).toBe("freefinance");
    expect(freefinance).not.toHaveProperty("auth.kind");
    expect(findConnectorForSecret("NOTION_API_KEY", "notion")).toMatchObject({
      id: "notion", auth: { kind: "apiKey", setting: "NOTION_API_KEY" },
    });
    expect(findConnectorForSecret("NOTION_API_KEY")).toBeNull();
  });
});
