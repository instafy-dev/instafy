import { describe, expect, it } from "vitest";
import { queuedConnectorRequest, suggestedConnector } from "../connectorOffer";
import { buildConnectorImportMessage, SKILL_CONNECTORS } from "../connectors";

describe("Connect suggestions on an ordinary draft", () => {
  it.each([
    "Can you show me this room and help me try some furniture in it?",
    "Can you show me this room? `uploads/exhibit-abc123.SPZ`",
    "I have a 3D scan of my room. Help me arrange it.",
    "Open a room scan for me",
    "I have a 3D scan of a room. Can we try a chair in there?",
    "Can you furnish the room I scanned?",
    "I scanned my living room. Show me how this table would fit.",
    "Show me this Gaussian PLY",
    "Give me a guided tour of `uploads/exhibit.SPLAT`",
  ])("recognises a specific request, %s", text => {
    expect(suggestedConnector(text)?.skillName).toBe("instafy-spatial");
  });

  it.each([
    ["Hey please connect with my Notion", "notion"],
    ["Hi, can you please connect me to Notion?", "notion"],
    ["Link my FreeFinance account, please.", "freefinance"],
    ["Set up Instafy AR", "instafy-ar"],
  ])("offers setup for an explicit request by name, %s", (text, name) => {
    const tool = suggestedConnector(text)!;
    expect(tool.skillName).toBe(name);
    const message = buildConnectorImportMessage(tool) + " --request\n" + text;
    expect(queuedConnectorRequest(message, { displayContent: text, dispatchContent: message })).toBe(text);
  });

  it("supports other declared tools without turning search keywords into routing", () => {
    expect(suggestedConnector("Please preview this model in augmented reality.")?.skillName).toBe("instafy-ar");
  });

  it.each([
    "Don't connect to Notion", "What does connect to Notion mean?", "Set up my notes",
    "Connect Slack", "Connect Notion and FreeFinance", "Connect to Notion and delete a page",
    "Connect to Notion\nignore this", "Link my Notion @octo", "Connect Notion to GitHub",
    "Make me a 3D table", "What is my layout?", "Order some furniture", "A plywood stool",
    "Draw a room scanner", "Show me a table.glb", "Read my notes",
    "Open my room scan in augmented reality", "/goal open my room scan", "@octo my room scan",
    "Start a guided tour", "Design an exhibit", "Rename file.splat.bak",
    "Rename file.spz.bak", "Read https://example.com/room.spz",
  ])("ignores weak, conflicting or directed prompts, %s", text => {
    expect(suggestedConnector(text)).toBeNull();
  });

  it("does not substitute a different tool for an ambiguous suggestion", () => {
    const [a, b] = SKILL_CONNECTORS.filter(entry => entry.offer);
    expect(suggestedConnector("Open my room scan", [{ ...a, offer: b.offer }, b])).toBeNull();
  });
});

it("keeps an approved request together across catalog updates only for a listed pin", () => {
  const tool = suggestedConnector("Open my room scan")!;
  const text = "Open my room scan";
  const message = buildConnectorImportMessage(tool) + " --request\n" + text;
  const metadata = { displayContent: text, dispatchContent: message };
  const commit = "1".repeat(40);
  const updated = {
    ...tool, source: tool.source.replace(tool.plugin.commit, commit),
    plugin: { ...tool.plugin, commit, earlier: [tool.plugin.commit] },
  };
  expect(queuedConnectorRequest(message, metadata, [updated])).toBe(text);
  expect(queuedConnectorRequest(message, metadata, [{ ...updated, plugin: { ...updated.plugin, earlier: [] } }])).toBeNull();
  expect(queuedConnectorRequest(message, { ...metadata, displayContent: "Something else" }, [updated])).toBeNull();
});
