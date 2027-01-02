import { ConversationMessageContext } from "../../../../workspace/ConversationMessageContext";
import { ConversationPreviewContext } from "../../../../workspace/ConversationPreviewContext";
import { ConversationFileContext } from "../../../../workspace/ConversationFileContext";
// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MessageContent } from "../ChatMessageContent";
import * as dialect from "../chatMessageDialect";
import { AssistantMessageEntry, ChatRuntimeActivityContext, UserMessageBubble } from "../ChatMessageEntries";
import type { ChatMessage } from "../../types";

const { getWorkspaceFileRawUrl, readWorkspaceFile } = vi.hoisted(() => ({
  getWorkspaceFileRawUrl: vi.fn(),
  readWorkspaceFile: vi.fn(),
}));
const modelPreview = vi.hoisted(() => ({
  capabilities: vi.fn(),
  previewWorkspaceModel: vi.fn(),
  versioning: vi.fn(),
}));
vi.mock("../../../../ar/nativeAR", () => ({
  capabilities: modelPreview.capabilities,
  previewFormat: () => "glb",
}));
vi.mock("../../../../ar/modelPreview", () => ({ previewWorkspaceModel: modelPreview.previewWorkspaceModel }));
vi.mock("../../../../runtime/useRuntime", () => ({ useRuntime: () => ({ effectiveRuntimeId: "runtime-1" }) }));
vi.mock("../../../../workspace/useActiveWorkspaceVersioning", () => ({
  useWorkspaceVersioningForProject: modelPreview.versioning,
}));
const openConversationTab = vi.fn();
const openPanelTab = vi.fn();
const requestUrlPush = vi.fn();
const resolveConversationByController = vi.fn();
const showStatusMock = vi.fn();

vi.mock("../../../../sdk/instafy", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../../sdk/instafy")>();
  return {
    ...actual,
    controllerClient: {
      ...actual.controllerClient,
      workspace: {
        ...actual.controllerClient.workspace,
        files: {
          ...actual.controllerClient.workspace.files,
          getRawUrl: getWorkspaceFileRawUrl,
          read: readWorkspaceFile,
        },
      },
    },
  };
});

vi.mock("../../../../conversations/ConversationsProvider", () => ({
  useConversations: () => {
    throw new Error("Message bodies must not subscribe to composer draft state.");
  },
}));

vi.mock("../../../../conversations/ConversationMessageMetadata", () => {
  const extraAgentHandles = ["custom-agent"];
  return {
    useConversationMessageMetadata: () => ({
      resolveConversationLocalId: (id: string) => resolveConversationByController(id)?.localId ?? null,
      extraAgentHandles,
    }),
  };
});

vi.mock("../../../../conversations/useConversation", () => ({
  useConversation: () => {
    throw new Error("Message bodies must not mount conversation history or dispatch effects.");
  },
}));

vi.mock("../../../../workspace/WorkspaceTabsProvider", () => ({
  useWorkspaceTabs: () => ({
    openConversationTab,
    openPanelTab,
    requestUrlPush,
  }),
}));

vi.mock("../../../../status/useStatus", () => ({
  useStatus: () => ({
    showStatus: showStatusMock,
  }),
}));

describe("ChatMessageContent", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.stubGlobal("CSS", { escape: (value: string) => value.replace(/[^a-zA-Z0-9_-]/g, "\\$&") });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    openConversationTab.mockReset();
    openPanelTab.mockReset();
    requestUrlPush.mockReset();
    resolveConversationByController.mockReset();
    showStatusMock.mockReset();
    getWorkspaceFileRawUrl.mockReset();
    readWorkspaceFile.mockReset();
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    const runtimeWindow = window as typeof window & { __INSTAFY_PENDING_OPEN_WORKSPACE_FILE__?: unknown };
    delete runtimeWindow.__INSTAFY_PENDING_OPEN_WORKSPACE_FILE__;
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("renders a markdown pipe table as a table that scrolls inside its own frame", async () => {
    await act(async () => {
      root.render(
        <MessageContent
          content={[
            "Two options:",
            "",
            "| Plan | Monthly cost |",
            "|---|---:|",
            "| [Starter](https://example.com/plans/starter) | $10 |",
            "| **Team** | $40 |",
          ].join("\n")}
        />,
      );
    });

    const frame = container.querySelector('[data-testid="chat-message-table"]');
    expect(frame).not.toBeNull();
    // The narrow chat column beside a pane scrolls the table, not the bubble.
    expect(frame!.className).toContain("overflow-x-auto");
    expect(frame!.className).toContain("max-w-full");
    expect(container.textContent).not.toContain("|");
    const headers = Array.from(frame!.querySelectorAll("th")).map((cell) => cell.textContent);
    expect(headers).toEqual(["Plan", "Monthly cost"]);
    const rows = Array.from(frame!.querySelectorAll("tbody tr"));
    expect(rows).toHaveLength(2);
    // Cells keep the chat's inline formatting: links and bold.
    expect(rows[0]!.querySelector("a")?.getAttribute("href")).toBe("https://example.com/plans/starter");
    expect(rows[1]!.querySelector("strong")?.textContent).toBe("Team");
    expect((rows[0]!.children[1] as HTMLElement).style.textAlign).toBe("right");
  });

  it("renders configured and supplied agent mentions without mounting a conversation controller", async () => {
    await act(async () => {
      root.render(<MessageContent content="Ask @custom-agent and @supplied-agent with @octo." mentionableAgentHandles={["supplied-agent"]} />);
    });

    expect(Array.from(container.querySelectorAll('[data-testid="chat-agent-mention"]')).map((node) => node.textContent))
      .toEqual(["@custom-agent", "@supplied-agent", "@octo"]);
  });

  it("routes ordinary chat links through the current owner without bypassing a refusal", async () => {
    const open = vi.fn(() => false);
    const chat = "f72f60cc-91c3-4629-9870-8d0b46618ff1";
    resolveConversationByController.mockReturnValue({ localId: "wrong-chat" });
    await act(async () => root.render(
      <ConversationMessageContext.Provider value={open}>
        <MessageContent projectId="current" content={`See [[conversation:${chat}|Review]].`} />
      </ConversationMessageContext.Provider>,
    ));
    container.querySelector<HTMLButtonElement>('[data-testid="chat-message-inline-reference"]')!.click();
    expect(open).toHaveBeenCalledWith({ projectId: "current", conversationControllerId: chat });
    expect(openConversationTab).not.toHaveBeenCalled();
    expect(showStatusMock).toHaveBeenCalledOnce();
  });

  it("keeps a connected citation scoped even when a local ID appears to match", async () => {
    const open = vi.fn(() => false);
    const target = "e9aac03b-ab7d-4596-89a6-aeac5744b723";
    const chat = "f72f60cc-91c3-4629-9870-8d0b46618ff1";
    resolveConversationByController.mockReturnValue({ localId: "wrong-chat" });
    await act(async () => root.render(
      <ConversationMessageContext.Provider value={open}>
        <MessageContent projectId="current" content={`Waiting for [[conversation:${target}/${chat}|Launch review]].`} />
      </ConversationMessageContext.Provider>,
    ));
    const chip = container.querySelector<HTMLButtonElement>('[data-testid="chat-message-inline-reference"]')!;
    expect(chip.textContent).toBe("Launch review");
    expect(chip.title).not.toContain(chat);
    chip.click();
    expect(open).toHaveBeenCalledWith({ projectId: "current", connectedProjectId: target, conversationControllerId: chat });
    expect(openConversationTab).not.toHaveBeenCalled();
    expect(showStatusMock).toHaveBeenCalledOnce();
  });

  describe("adjacent connected sources", () => {
    const sources = [1, 2, 3, 4].map(index => ({
      projectId: "current",
      connectedProjectId: `e9aac03b-ab7d-4596-89a6-aeac5744b72${index}`,
      conversationControllerId: `f72f60cc-91c3-4629-9870-8d0b46618ff${index}`,
    }));
    const [a, b, c, d] = sources.map(({ connectedProjectId, conversationControllerId }, index) =>
      `[[conversation:${connectedProjectId}/${conversationControllerId}|Source ${index + 1}]]`);
    const chips = () => Array.from(container.querySelectorAll<HTMLButtonElement>('[data-testid="chat-message-inline-reference"]'))
      .filter(chip => !chip.closest("[hidden]"));

    it("keeps the first chat one click away and reveals each remaining destination in order", async () => {
      const open = vi.fn(() => true);
      await act(async () => root.render(
        <ConversationMessageContext.Provider value={open}>
          <MessageContent isAssistantReply projectId="current" content={`Review ${a} ${b}, ${c} · ${d}. Then reply.`} />
        </ConversationMessageContext.Provider>,
      ));
      const toggle = container.querySelector<HTMLButtonElement>('[aria-label="Show 3 more references"]')!;
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
      expect(toggle.parentElement?.textContent).toMatch(/\.$/);
      expect(chips().map(chip => chip.textContent)).toEqual(["Source 1"]);
      chips()[0]!.click();
      expect(open).toHaveBeenCalledWith(sources[0]);
      await act(async () => toggle.click());
      expect(toggle.getAttribute("aria-expanded")).toBe("true");
      expect(toggle.getAttribute("aria-label")).toBe("Show fewer references");
      expect(toggle.textContent).toBe("Show fewer");
      const rest = document.getElementById(toggle.getAttribute("aria-controls")!)!;
      expect(rest.querySelectorAll('[data-testid="chat-message-inline-reference"]')).toHaveLength(3);
      expect(chips().at(-1)?.parentElement?.textContent).toBe("Source 4.");
      expect(toggle.parentElement?.textContent).not.toContain(".");
      chips().slice(1).forEach(chip => chip.click());
      expect(open.mock.calls).toEqual(sources.map(source => [source]));
      await act(async () => toggle.click());
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
      expect(chips()).toHaveLength(1);
      expect(container.textContent).toMatch(/^Review Source 1.*\. Then reply\.$/);
    });

    it("folds three together but leaves pairs, separate actions, quotes, code and other speakers alone", async () => {
      const group = `${a} ${b} ${c}`;
      for (const content of [group, `- Sources ${group}`]) {
        await act(async () => root.render(<MessageContent isAssistantReply content={content} />));
        expect(container.querySelector('[aria-label="Show 2 more references"]')).not.toBeNull();
      }
      for (const { count, ...props } of [
        { isAssistantReply: true, content: `${a} ${b}`, count: 2 },
        { isAssistantReply: true, content: `Approve ${a}. Check ${b} then open ${c}.`, count: 3 },
        { isAssistantReply: true, content: `> ${group}`, count: 3 },
        { isAssistantReply: true, content: "`" + group + "`", count: 0 },
        { content: `See ${group}.`, count: 3 },
        { isOwnMessage: true, content: `See ${group}.`, count: 3 },
      ]) {
        await act(async () => root.render(<MessageContent {...props} />));
        expect(container.querySelector('[aria-label$="more references"]'), props.content).toBeNull();
        expect(chips(), props.content).toHaveLength(count);
      }
    });
  });

  it("renders inline conversation, thread, and message references and opens the containing conversation", async () => {
    resolveConversationByController.mockImplementation((controllerId: string) => {
      if (controllerId === "conversation-controller-789") {
        return { localId: "conversation-local-789" };
      }
      if (controllerId === "thread-controller-123") {
        return { localId: "thread-local-123" };
      }
      return null;
    });

    await act(async () => {
      root.render(
        <MessageContent content="Context from [[conversation:conversation-controller-789|Prior audit]]. Tracked in [[thread:thread-controller-123|@octo]]. See [[message:thread-controller-123/message-456|latest trace]]." />,
      );
    });

    const refs = Array.from(container.querySelectorAll('[data-testid="chat-message-inline-reference"]'));
    expect(refs).toHaveLength(3);
    expect(refs.map((entry) => entry.textContent?.trim())).toEqual(["Prior audit", "@octo", "latest trace"]);
    expect(refs.map((entry) => entry.getAttribute("data-inline-ref-kind"))).toEqual([
      "conversation",
      "thread",
      "message",
    ]);
    expect(refs[0]?.getAttribute("title")).toBe(
      "Open referenced conversation: Prior audit\nStable conversation id: conversation-controller-789",
    );
    expect(refs[1]?.getAttribute("title")).toBe(
      "Open referenced thread: @octo\nStable thread id: thread-controller-123",
    );
    expect(refs[2]?.getAttribute("aria-label")).toBe("Open referenced message: latest trace");
    expect(refs[2]?.getAttribute("title")).toBe(
      "Open referenced message: latest trace\nStable message id: thread-controller-123/message-456",
    );

    (refs[0] as HTMLButtonElement).click();
    (refs[1] as HTMLButtonElement).click();
    (refs[2] as HTMLButtonElement).click();

    expect(requestUrlPush).toHaveBeenCalledTimes(3);
    expect(openConversationTab).toHaveBeenCalledTimes(3);
    expect(openConversationTab).toHaveBeenNthCalledWith(1, "conversation-local-789");
    expect(openConversationTab).toHaveBeenNthCalledWith(2, "thread-local-123");
    expect(openConversationTab).toHaveBeenNthCalledWith(3, "thread-local-123");
    expect(showStatusMock).not.toHaveBeenCalled();
  });

  it("renders explicit recovered workstream lines as a compact clickable workstream rail", async () => {
    resolveConversationByController.mockImplementation((controllerId: string) => {
      if (controllerId === "conversation-controller-789") {
        return { localId: "conversation-local-789" };
      }
      if (controllerId === "thread-controller-123") {
        return { localId: "thread-local-123" };
      }
      return null;
    });

    await act(async () => {
      root.render(
        <MessageContent
          content={
            "I found the existing lanes that now need coordination.\nWorkstreams: [[conversation:conversation-controller-789|frontend lane]] · [[thread:thread-controller-123|@runtime lane]]\nI will answer from those flows first."
          }
        />,
      );
    });

    const rail = container.querySelector('[data-testid="team-flow-inline-status"]');
    expect(rail).not.toBeNull();
    expect(rail?.getAttribute("aria-label")).toBe("2 referenced workstreams");
    expect(container.querySelector('[data-testid="team-flow-team-chip"]')?.textContent?.trim()).toBe("Workstreams");
    expect(container.textContent).not.toContain("Workstreams:");
    expect(container.textContent).toContain("frontend lane");
    expect(container.textContent).toContain("@runtime lane");

    const refs = Array.from(rail?.querySelectorAll('[data-testid="chat-message-inline-reference"]') ?? []);
    expect(refs).toHaveLength(2);
    expect(refs.map((entry) => entry.textContent?.trim())).toEqual(["frontend lane", "@runtime lane"]);
    expect(refs[0]?.className).not.toContain("mx-0.5");

    (refs[0] as HTMLButtonElement).click();
    (refs[1] as HTMLButtonElement).click();

    expect(requestUrlPush).toHaveBeenCalledTimes(2);
    expect(openConversationTab).toHaveBeenNthCalledWith(1, "conversation-local-789");
    expect(openConversationTab).toHaveBeenNthCalledWith(2, "thread-local-123");
  });

  it("folds only the verified repeat in my own bubble and reveals the complete reply on request", async () => {
    const repeatedQuote = "> From honey\n> Check the name.\n> \n> Add a test for this case.";
    const instruction = "@alpha Check this feedback before editing.";
    const content = instruction + "\n" + repeatedQuote;
    await act(async () => root.render(<MessageContent isOwnMessage content={content} repeatedQuote={repeatedQuote} />));
    const toggle = container.querySelector<HTMLButtonElement>('[data-testid="chat-repeated-quote-toggle"]')!;
    expect(container.textContent).toContain(instruction);
    expect(toggle.textContent).toContain("From honey");
    expect(toggle.textContent).toContain("Show quote");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    const details = document.getElementById(toggle.getAttribute("aria-controls")!)!;
    expect(details.hidden).toBe(true);
    expect(container.querySelector('[data-testid="chat-message-quote-source-reference"]')).toBeNull();
    await act(async () => toggle.click());
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(details.hidden).toBe(false);
    expect(Array.from(details.querySelectorAll("p"), (line) => line.textContent?.trim()))
      .toEqual(["Check the name.", "", "Add a test for this case."]);
    await act(async () => toggle.click());
    expect(details.hidden).toBe(true);
    expect(container.textContent).toContain(instruction);
  });

  it("keeps ordinary, edited and other senders’ quotes visible even if their bylines match", async () => {
    const quote = "> From honey\n> First line.\n> Second line.\n> Third line.";
    for (const props of [
      { isOwnMessage: true, content: quote },
      { isOwnMessage: true, content: quote + "\n> Keep this edit.", repeatedQuote: quote },
      { isOwnMessage: true, content: quote + "\nMy instruction.", repeatedQuote: quote },
      { content: quote, repeatedQuote: quote },
    ]) {
      await act(async () => root.render(<MessageContent {...props} />));
      expect(container.querySelector("blockquote button")).toBeNull();
      expect(container.textContent).toContain("Third line.");
    }
  });

  it("shows a two-line teaser for a long selected passage, independently from the original source action", async () => {
    resolveConversationByController.mockReturnValue({ localId: "local" });
    const selectedText = "Check the project name.\nThe setup still mentions the old name.\nRun setup again.";
    const content = "> Check the project name.\n> The setup still mentions the old name.\n> Run setup again.\n\nFix just the example.";
    const metadata = { prompt_metadata: { replyContext: {
      kind: "message_selection", conversationId: "source-chat", messageId: "4c65f0ae-1709-418c-81bd-f697a113f456", selectedText,
    } } };
    await act(async () => root.render(<MessageContent content={content} isOwnMessage metadata={metadata} />));
    const toggle = container.querySelector<HTMLButtonElement>('[data-testid="chat-selected-quote-toggle"]')!;
    const source = container.querySelector<HTMLButtonElement>('[data-testid="chat-message-quote-source-reference"]')!;
    expect(container.textContent).toContain("Fix just the example.");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.querySelector(".line-clamp-2")?.textContent).toContain("Check the project name.");
    expect(toggle.contains(source)).toBe(false);
    await act(async () => source.click());
    expect(openConversationTab).toHaveBeenCalledWith("local");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    await act(async () => toggle.click());
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(Array.from(container.querySelectorAll("blockquote p"), (line) => line.textContent).join("\n")).toBe(selectedText);
    expect(container.textContent).toContain("Fix just the example.");
    await act(async () => toggle.click());
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    await act(async () => root.render(<MessageContent content={content.replace("Run setup", "Never run setup")} isOwnMessage metadata={metadata} />));
    expect(container.querySelector('[data-testid="chat-selected-quote-toggle"]')).toBeNull();
    expect(container.textContent).toContain("Never run setup again.");
  });

  it("leaves a short selection open and its file links available", async () => {
    const selectedText = "Check `README.md`";
    const metadata = { replyContext: { kind: "message_selection", selectedText } };
    await act(async () => root.render(<MessageContent content={"> " + selectedText} isOwnMessage metadata={metadata} />));
    expect(container.querySelector('[data-testid="chat-selected-quote-toggle"]')).toBeNull();
    expect(container.querySelector('[data-testid="chat-message-file-reference-inline"]')?.textContent).toContain("README.md");
  });

  it("wraps a long chat title without truncating it or dropping its punctuation or navigation", async () => {
    const title = "Project rename and migration checklist for the release candidate on Friday";
    resolveConversationByController.mockReturnValue({ localId: "local" });
    await act(async () => root.render(<MessageContent content={"Check [[conversation:chat-id|" + title + "]]!"} isOwnMessage />));
    const ref = container.querySelector<HTMLElement>('[data-testid="chat-message-inline-reference"]')!;
    expect(ref.textContent).toBe(title);
    expect(ref.getAttribute("role")).toBe("link");
    expect(ref.getAttribute("aria-label")).toBe("Open referenced conversation: " + title);
    expect(ref.querySelector(".truncate")).toBeNull();
    expect(ref.closest('[data-testid="chat-message-chip-glue"]')?.textContent).toBe(title + "!");
    await act(async () => ref.click());
    expect(openConversationTab).toHaveBeenCalledWith("local");
  });

  it("groups a bare list with a narrow-pane disclosure but never folds intervening instructions", async () => {
    const first = "[[conversation:a|First]]";
    const second = "[[thread:b|Second]]";
    const group = first + " · " + second + ", [[conversation:c|Third]]";
    await act(async () => root.render(<MessageContent content={"Check these.\n" + group + "\nThen reply."} isOwnMessage />));
    const rail = container.querySelector('[data-testid="team-flow-inline-status"]')!;
    const toggle = rail.querySelector<HTMLButtonElement>("button")!;
    expect(toggle.textContent).toBe("+2");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(rail.getAttribute("data-open")).toBe("false");
    expect(container.textContent).toContain("Check these.");
    expect(container.textContent).toContain("Then reply.");
    await act(async () => toggle.click());
    expect(rail.getAttribute("data-open")).toBe("true");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(Array.from(rail.querySelectorAll('[data-testid="chat-message-inline-reference"]'), (el) => el.textContent))
      .toEqual(["First", "Second", "Third"]);
    await act(async () => toggle.click());
    expect(rail.getAttribute("data-open")).toBe("false");
    for (const content of [first + " and " + second, first + " → " + second, "Compare: " + group, group + "?"]) {
      await act(async () => root.render(<MessageContent content={content} isOwnMessage />));
      expect(container.querySelector('[data-testid="team-flow-inline-status"]')).toBeNull();
      expect(container.textContent).toBe(content.replace(/\[\[(?:conversation|thread):.\|([^\]]+)\]\]/g, "$1"));
    }
  });

  it("renders markdown-style quotes as compact quote blocks", async () => {
    await act(async () => {
      root.render(
        <MessageContent
          content={"> Inspect `bigint.ts:15` before editing.\n> Keep the answer short.\n\nSummarize"}
          projectId="project-1"
        />,
      );
    });

    const quote = container.querySelector("blockquote");
    expect(quote).not.toBeNull();
    expect(quote?.textContent).toContain("Inspect");
    expect(quote?.textContent).toContain("bigint.ts:15");
    expect(quote?.textContent).toContain("Keep the answer short.");
    expect(quote?.textContent).not.toContain("> Inspect");
    expect(container.textContent).toContain("Summarize");
    expect(quote?.querySelector("svg")).not.toBeNull();
    expect(quote?.querySelector('[data-testid="chat-message-quote-source-reference"]')).toBeNull();

    const fileChip = quote?.querySelector('[data-testid="chat-message-file-reference-inline"]');
    expect(fileChip?.textContent?.trim()).toBe("bigint.ts:15");
  });

  it("opens the source message from selection reply quote metadata", async () => {
    resolveConversationByController.mockImplementation((controllerId: string) => {
      if (controllerId === "conversation-controller-123") {
        return { localId: "conversation-local-123" };
      }
      return null;
    });

    await act(async () => {
      root.render(
        <MessageContent
          content={"> Selected source text.\n\nExplain more"}
          metadata={{
            replyContext: {
              kind: "message_selection",
              conversationId: "conversation-controller-123",
              messageId: "4c65f0ae-1709-418c-81bd-f697a113f456",
              action: "explain_more",
              selectedText: "Selected source text.",
              textStart: 10,
              textEnd: 31,
              selectionHash: "abc123",
              sourceContentHash: "def456",
            },
          }}
        />,
      );
    });

    const sourceButton = container.querySelector<HTMLButtonElement>(
      '[data-testid="chat-message-quote-source-reference"]',
    );
    expect(sourceButton).not.toBeNull();
    expect(sourceButton?.getAttribute("data-conversation-id")).toBe("conversation-controller-123");
    expect(sourceButton?.getAttribute("data-message-id")).toBe("4c65f0ae-1709-418c-81bd-f697a113f456");
    expect(sourceButton?.getAttribute("aria-label")).toBe("Open quoted source");

    sourceButton?.click();

    expect(requestUrlPush).toHaveBeenCalledTimes(1);
    expect(openConversationTab).toHaveBeenCalledWith("conversation-local-123");
    expect(showStatusMock).not.toHaveBeenCalled();
  });

  it("opens the source message when selection metadata is nested in prompt metadata", async () => {
    resolveConversationByController.mockImplementation((controllerId: string) => {
      if (controllerId === "conversation-controller-456") {
        return { localId: "conversation-local-456" };
      }
      return null;
    });

    await act(async () => {
      root.render(
        <MessageContent
          content={"> Selected source text.\n\nSummarize"}
          metadata={{
            prompt_metadata: {
              reply_context: {
                kind: "message_selection",
                conversation_id: "conversation-controller-456",
                message_id: "4c65f0ae-1709-418c-81bd-f697a113f789",
                action: "summarize",
                selected_text: "Selected source text.",
              },
            },
          }}
        />,
      );
    });

    const sourceButton = container.querySelector<HTMLButtonElement>(
      '[data-testid="chat-message-quote-source-reference"]',
    );
    expect(sourceButton).not.toBeNull();
    expect(sourceButton?.getAttribute("data-conversation-id")).toBe("conversation-controller-456");
    expect(sourceButton?.getAttribute("data-message-id")).toBe("4c65f0ae-1709-418c-81bd-f697a113f789");

    sourceButton?.click();

    expect(requestUrlPush).toHaveBeenCalledTimes(1);
    expect(openConversationTab).toHaveBeenCalledWith("conversation-local-456");
    expect(showStatusMock).not.toHaveBeenCalled();
  });

  // Quotes from an agent's turn used to name the row the chat draws it as.
  it("offers no way to a quoted source that no saved message can be found by", async () => {
    resolveConversationByController.mockImplementation(() => ({ localId: "conversation-local-456" }));
    await act(async () => {
      root.render(
        <MessageContent
          content={"> Selected source text.\n\nExplain more"}
          metadata={{
            replyContext: {
              kind: "message_selection",
              conversationId: "conversation-controller-456",
              messageId: "agent-job-thread:4c65f0ae-1709-418c-81bd-f697a113f789",
              selectedText: "Selected source text.",
            },
          }}
        />,
      );
    });

    expect(container.querySelector("blockquote")).not.toBeNull();
    expect(container.querySelector('[data-testid="chat-message-quote-source-reference"]')).toBeNull();
  });

  it("keeps hand-typed quote blocks decorative when no source metadata exists", async () => {
    await act(async () => {
      root.render(<MessageContent content={"> ---\n\nManual quote"} />);
    });

    expect(container.querySelector("blockquote")).not.toBeNull();
    expect(container.querySelector('[data-testid="chat-message-quote-source-reference"]')).toBeNull();
  });

  it("keeps short single-agent answers free of team coordination chrome", async () => {
    await act(async () => {
      root.render(<MessageContent content="2" />);
    });

    expect(container.textContent?.trim()).toBe("2");
    expect(container.querySelector('[data-testid="team-flow-inline-status"]')).toBeNull();
    expect(container.querySelector('[data-testid="team-flow-team-chip"]')).toBeNull();
    expect(container.querySelector('[data-testid="chat-message-inline-reference"]')).toBeNull();
  });

  it("renders hard-wrapped source text as one paragraph instead of one <p> per source line (#210)", async () => {
    const hardWrapped = [
      "You are an autonomous engineer running inside the Instafy agent",
      "stack. Each run of this runbook is ONE iteration: handle at most",
      "one bug, land it, and stop. Small, safe, reviewable changes",
      "are fine. Prefer doing less, correctly, over doing more.",
    ].join("\n");

    await act(async () => {
      root.render(<MessageContent content={hardWrapped} />);
    });

    const paragraphs = container.querySelectorAll("p");
    expect(paragraphs).toHaveLength(1);
    expect(paragraphs[0]?.className).not.toContain("mt-4");
    expect(paragraphs[0]?.className).toContain("whitespace-pre-wrap");
    // whitespace-pre-wrap renders the embedded "\n" as a line break while
    // keeping it a single <p> — textContent preserves the raw newlines.
    expect(paragraphs[0]?.textContent).toBe(hardWrapped);
  });

  it("still starts a new <p> only at a blank line, and keeps a chat author's newline as a break", async () => {
    await act(async () => {
      root.render(<MessageContent content={"para one line a\npara one line b\n\npara two"} />);
    });

    const paragraphs = container.querySelectorAll("p");
    expect(paragraphs).toHaveLength(2);
    expect(paragraphs[0]?.textContent).toBe("para one line a\npara one line b");
    expect(paragraphs[0]?.className).not.toContain("mt-4");
    expect(paragraphs[1]?.textContent).toBe("para two");
    expect(paragraphs[1]?.className).toContain("mt-4");
  });

  it("offers AI settings from upstream quota failures", async () => {
    const quotaError = `unexpected status 502 Bad Gateway: upstream request failed (credential_source=claim, endpoint=api.openai.com/v1/responses): backend responded with 429 Too Many Requests: {
      "error": {
        "message": "You exceeded your current quota.",
        "type": "insufficient_quota",
        "code": "insufficient_quota"
      },
      "status": 429
    }`;

    await act(async () => {
      root.render(<MessageContent content={quotaError} />);
    });

    expect(container.textContent).toContain("Your AI account has reached its limit.");
    expect(container.textContent).toContain("not on your Instafy credits");
    const action = container.querySelector<HTMLButtonElement>('[data-testid="chat-message-proxy-error-action"]');
    expect(action?.textContent).toBe("Manage AI");

    action?.click();

    expect(requestUrlPush).toHaveBeenCalledTimes(1);
    expect(openPanelTab).toHaveBeenCalledWith("ai", { activate: true });
  });

  it("offers reconnect action from summarized credential failures", async () => {
    await act(async () => {
      root.render(<MessageContent content="Your AI connection needs you to sign in again." />);
    });

    expect(container.textContent).toContain("Your AI connection needs you to sign in again.");
    expect(container.textContent).toContain("Sign in again under Manage AI, then send your message again.");
    const action = container.querySelector<HTMLButtonElement>('[data-testid="chat-message-proxy-error-action"]');
    expect(action?.textContent).toBe("Manage AI");

    action?.click();

    expect(requestUrlPush).toHaveBeenCalledTimes(1);
    expect(openPanelTab).toHaveBeenCalledWith("ai", { activate: true });
  });

  it("keeps malformed reference tags as plain text and preserves mixed token parsing", async () => {
    resolveConversationByController.mockImplementation((controllerId: string) => {
      if (controllerId === "thread-controller-123") {
        return { localId: "thread-local-123" };
      }
      return null;
    });

    await act(async () => {
      root.render(
        <MessageContent
          content={"Malformed [[thread:|broken]] but valid [[thread:thread-controller-123]] plus @octo and docs/README.md:12"}
          mentionableAgentHandles={["octo"]}
        />,
      );
    });

    expect(container.textContent).toContain("Malformed [[thread:|broken]] but valid");
    const refs = Array.from(container.querySelectorAll('[data-testid="chat-message-inline-reference"]'));
    expect(refs).toHaveLength(1);
    expect(refs[0]?.textContent?.trim()).toBe("Referenced thread");
    expect(container.querySelector('[data-testid="chat-message-file-reference-inline"]')).not.toBeNull();
  });

  it("opens a chat file reference in its conversation pane without global navigation", async () => {
    const open = vi.fn();
    await act(async () => {
      root.render(<ConversationFileContext.Provider value={open}><MessageContent content="Inspect `notes.md:4`." projectId="project-1" /></ConversationFileContext.Provider>);
    });
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="chat-message-file-reference-inline"]')?.click());
    expect(open).toHaveBeenCalledWith({ path: "notes.md", line: 4, projectId: "project-1", returnTarget: "assistant" });
    expect(openPanelTab).not.toHaveBeenCalled();
    expect(requestUrlPush).not.toHaveBeenCalled();
  });

  it("reopens the referenced workspace file or site from history and ignores untrusted destinations", async () => {
    const open = vi.fn();
    const openPreview = vi.fn();
    const render = async (artifactContext: unknown, envelope?: "prompt_metadata" | "promptMetadata") => {
      const message: ChatMessage = {
        id: "follow-up", role: "user", timestamp: 1, content: "Change this.",
        metadata: envelope ? { [envelope]: { artifactContext } } : { artifactContext },
      };
      await act(async () => root.render(
        <ConversationFileContext.Provider value={open}>
          <ConversationPreviewContext.Provider value={{ openPreview, visiblePreviewId: null, titleFor: () => "Lisbon" }}>
            <UserMessageBubble message={message} projectId="current" />
          </ConversationPreviewContext.Provider>
        </ConversationFileContext.Provider>,
      ));
      const button = container.querySelector<HTMLButtonElement>('button[aria-label^="Open current"]');
      if (button) await act(async () => button.click());
      return button;
    };
    await render({ kind: "file", path: "plans/notes.md", startLine: 3, endLine: 5 });
    expect(open).toHaveBeenLastCalledWith({ path: "plans/notes.md", projectId: "current", line: 3, returnTarget: "assistant" });
    await render({ kind: "model", path: "cube.glb" });
    expect(open).toHaveBeenLastCalledWith(expect.objectContaining({ path: "cube.glb", projectId: "current" }));
    await render({ kind: "preview", previewId: "lisbon-1234", title: "untrusted" });
    expect(openPreview).toHaveBeenCalledExactlyOnceWith({ previewId: "lisbon-1234", title: "Lisbon" });
    expect(await render({ kind: "file", path: "../outside" })).toBeNull();
    expect(await render({ kind: "preview", previewId: "https://example.test/secret" })).toBeNull();
    expect(open).toHaveBeenCalledTimes(2);
    const version = { revision: "cd".repeat(20), blobOid: "ab".repeat(20) };
    const file = await render({ kind: "file", path: "plans/notes.md", startLine: 3, ...version });
    expect(file?.textContent).toContain("Version cdcdcdcd · Open current");
    expect(file?.textContent).not.toContain("Line");
    expect(open).toHaveBeenLastCalledWith({ path: "plans/notes.md", projectId: "current", line: undefined, returnTarget: "assistant" });
    const model = await render({ kind: "model", path: "cube.glb", ...version });
    expect(model?.getAttribute("aria-label")).toBe("Open current cube.glb · Version cdcdcdcd used in this message");
    for (const envelope of ["prompt_metadata", "promptMetadata"] as const) {
      const saved = await render({ kind: "model", path: "cube.glb", ...version }, envelope);
      expect(saved?.getAttribute("aria-label")).toBe(model?.getAttribute("aria-label"));
      expect(await render({ kind: "model", path: "../outside.glb", ...version }, envelope)).toBeNull();
    }
    const mapConfigPath = "sites/walk/map.config.json";
    const map = await render({ kind: "preview", previewId: "lisbon-1234", ...version, mapConfigPath });
    expect(map?.textContent).toContain("Version cdcdcdcd · Open current");
    expect(map?.textContent).not.toContain(mapConfigPath);
    expect(openPreview).toHaveBeenLastCalledWith({ previewId: "lisbon-1234", title: "Lisbon" });
    expect(await render({ kind: "preview", previewId: "lisbon-1234", ...version })).toBeNull();
    expect(await render({ kind: "preview", previewId: "lisbon-1234", ...version, mapConfigPath: "../docs" })).toBeNull();
    expect(await render({ kind: "file", path: "ok.md", ...version, mapConfigPath })).toBeNull();
    expect(await render({ kind: "file", path: "ok.md", revision: "HEAD", blobOid: version.blobOid })).toBeNull();
    expect(await render({ kind: "model", path: "ok.glb", revision: version.revision })).toBeNull();
  });

  describe("assistant model references", () => {
    const message: ChatMessage = {
      id: "model-reply", role: "assistant", content: "Try [the model](models/stand.glb).", timestamp: 1,
    };
    const signedUrl = "https://origin.invalid/raw/models/stand.glb?token=private-token";
    const open = vi.fn();
    const button = (text: string) => Array.from(container.querySelectorAll("button"))
      .find(node => node.textContent?.includes(text));
    const renderReply = async (projectId: string | null = "project-1") => {
      await act(async () => {
        root.render(
          <ConversationFileContext.Provider value={open}>
            <AssistantMessageEntry message={message} conversationMessages={[message]} projectId={projectId} />
          </ConversationFileContext.Provider>,
        );
      });
    };
    const delayGrant = () => {
      let release!: () => void;
      const grant = new Promise<string>(resolve => { release = () => resolve(signedUrl); });
      getWorkspaceFileRawUrl.mockReturnValueOnce(grant);
      return release;
    };
    const tap = async (text: string) => {
      const target = button(text);
      expect(target).toBeInstanceOf(HTMLButtonElement);
      await act(async () => {
        target!.click();
        await vi.dynamicImportSettled();
      });
    };

    beforeEach(() => {
      open.mockReset();
      modelPreview.capabilities.mockReset().mockResolvedValue({ preview: true });
      modelPreview.previewWorkspaceModel.mockReset().mockResolvedValue(undefined);
      modelPreview.versioning.mockReset().mockReturnValue({ mode: "legacy", originId: null, resolved: true });
      getWorkspaceFileRawUrl.mockResolvedValue(signedUrl);
    });

    it("presents a standalone document and model together, with AR separate from Open", async () => {
      const reply = { ...message, content: "`walk.md`\n`marker.glb`" };
      await act(async () => root.render(
        <ConversationFileContext.Provider value={open}>
          <AssistantMessageEntry message={reply} conversationMessages={[reply]} projectId="project-1" />
        </ConversationFileContext.Provider>,
      ));
      const rows = container.querySelectorAll("ul > li > [data-testid='chat-artifact-file']");
      expect(rows).toHaveLength(2);
      expect(rows[0]?.querySelector("button")?.getAttribute("aria-label")).toBe("Open workspace file: walk.md");
      expect(rows[1]?.querySelector("button")?.getAttribute("aria-label")).toBe("Open marker.glb in 3D");
      expect(rows[1]?.querySelectorAll("button")).toHaveLength(2);
      expect(rows[1]?.querySelector("button button")).toBeNull();
      expect(button("View in AR")).toBeDefined();
      await tap("marker.glb");
      expect(open).toHaveBeenCalledWith(expect.objectContaining({ path: "marker.glb" }));
      expect(getWorkspaceFileRawUrl).not.toHaveBeenCalled();
    });

    it("keeps artifact mentions compact in sentences, quotes and user messages", async () => {
      await act(async () => root.render(<>
        <MessageContent isAssistantReply content={"Inspect `walk.md` and `marker.glb`.\n\n> `walk.md`"} />
        <MessageContent isOwnMessage content={"`walk.md`\n`marker.glb`"} />
      </>));
      expect(container.querySelector("[data-testid='chat-artifact-file']")).toBeNull();
      const links = container.querySelectorAll("[data-workspace-path]");
      expect(links).toHaveLength(5);
      expect(links[0]?.className).toEqual(links[1]?.className);
    });

    it("previews the active runtime's model only after tapping View in AR", async () => {
      await renderReply();
      expect(getWorkspaceFileRawUrl).not.toHaveBeenCalled();
      expect(modelPreview.previewWorkspaceModel).not.toHaveBeenCalled();
      await tap("View in AR");
      expect(getWorkspaceFileRawUrl).toHaveBeenCalledExactlyOnceWith({
        projectId: "project-1", path: "models/stand.glb", runtimeId: "runtime-1",
      });
      expect(modelPreview.previewWorkspaceModel).toHaveBeenCalledExactlyOnceWith(signedUrl, "glb", expect.any(AbortSignal));
      expect(container.innerHTML).not.toContain("private-token");
      expect(readWorkspaceFile).not.toHaveBeenCalled();
      expect(open).toHaveBeenCalledExactlyOnceWith({
        path: "models/stand.glb", projectId: "project-1", returnTarget: "assistant",
      }, "chat");
    });

    it("opens only the returned cube, without reactivating a quoted reply or launching twice", async () => {
      const releaseGrant = delayGrant();
      const reply = { ...message, content: "> **`old.glb`**\n\nHere’s `cube.glb`, a blue cube measuring 20 cm per side." };
      await act(async () => {
        root.render(<AssistantMessageEntry message={reply} conversationMessages={[reply]} projectId="project-1" />);
      });
      expect(modelPreview.capabilities).toHaveBeenCalledOnce();
      await tap("View in AR");
      expect(button("Opening")?.disabled).toBe(true);
      await tap("Opening");
      expect(getWorkspaceFileRawUrl).toHaveBeenCalledExactlyOnceWith({
        projectId: "project-1", path: "cube.glb", runtimeId: "runtime-1",
      });
      await act(async () => {
        releaseGrant();
        await vi.dynamicImportSettled();
      });
      expect(modelPreview.previewWorkspaceModel).toHaveBeenCalledOnce();
      expect(button("View in AR")?.disabled).toBe(false);
    });

    it("allows retry after a native failure and keeps the reason private", async () => {
      modelPreview.previewWorkspaceModel.mockRejectedValueOnce(new Error("denied: private-token"));
      await renderReply();
      await tap("View in AR");
      expect(container.querySelector('[role="alert"]')?.textContent).toBeTruthy();
      expect(container.innerHTML).not.toContain("private-token");
      await tap("View in AR");
      expect(container.querySelector('[role="alert"]')).toBeNull();
      expect(modelPreview.previewWorkspaceModel).toHaveBeenCalledTimes(2);
    });

    it("keeps the filename in the conversation file viewer when AR is unavailable", async () => {
      modelPreview.capabilities.mockResolvedValue({ preview: false });
      await renderReply();
      expect(button("View in AR")).toBeUndefined();
      await tap("stand.glb");
      expect(open).toHaveBeenCalledExactlyOnceWith({
        projectId: "project-1", path: "models/stand.glb", returnTarget: "assistant",
      });
      expect(getWorkspaceFileRawUrl).not.toHaveBeenCalled();
      expect(openPanelTab).not.toHaveBeenCalled();
    });

    it.each(["missing", "rejected"])("handles a %s access grant without disclosing the pinned origin URL", async failure => {
      modelPreview.versioning.mockReturnValue({ mode: "desktop", originId: "origin-1", resolved: true });
      if (failure === "missing") getWorkspaceFileRawUrl.mockResolvedValue(null);
      else getWorkspaceFileRawUrl.mockRejectedValue(new Error(`Access denied at ${signedUrl}`));
      await renderReply();
      await tap("View in AR");
      expect(getWorkspaceFileRawUrl).toHaveBeenCalledExactlyOnceWith({
        projectId: "project-1", path: "models/stand.glb", routing: "default", originId: "origin-1",
      });
      expect(container.querySelector('[role="alert"]')?.textContent).toBeTruthy();
      expect(container.innerHTML).not.toContain("private-token");
      expect(modelPreview.previewWorkspaceModel).not.toHaveBeenCalled();
      await tap("stand.glb");
      expect(open).toHaveBeenCalledOnce();
    });

    it("discards a late signed URL even after switching back to the original project", async () => {
      const releaseGrant = delayGrant();
      await renderReply();
      await tap("View in AR");
      expect(getWorkspaceFileRawUrl).toHaveBeenCalledOnce();
      await renderReply("project-2");
      await renderReply();
      await act(async () => {
        releaseGrant();
        await vi.dynamicImportSettled();
      });
      expect(modelPreview.previewWorkspaceModel).not.toHaveBeenCalled();
      expect(container.querySelector('[role="alert"]')).toBeNull();
    });

    it("keeps file links without AR for own messages, collaborators and replies without a project", async () => {
      const user: ChatMessage = { ...message, id: "user-model", role: "user" };
      await act(async () => {
        root.render(<>
          <UserMessageBubble message={user} projectId="project-1" align="right" />
          <UserMessageBubble message={user} projectId="project-1" align="left" />
          <AssistantMessageEntry message={message} conversationMessages={[message]} projectId={null} />
        </>);
      });
      expect(container.querySelectorAll('button[data-workspace-path="models/stand.glb"]')).toHaveLength(3);
      expect(button("View in AR")).toBeUndefined();
      expect(modelPreview.capabilities).not.toHaveBeenCalled();
      expect(getWorkspaceFileRawUrl).not.toHaveBeenCalled();
    });
  });

  it("renders inline code without leaking markdown backticks", async () => {
    await act(async () => {
      root.render(<MessageContent content="Inspect `TODO.md` before running `pnpm test` or mentioning `@octo`." projectId="project-1" />);
    });

    expect(container.textContent).not.toContain("`");

    const fileRef = container.querySelector('[data-testid="chat-message-file-reference-inline"]') as HTMLButtonElement | null;
    expect(fileRef).not.toBeNull();
    expect(fileRef?.textContent?.trim()).toBe("TODO.md");
    expect(fileRef?.getAttribute("title")).toBe("TODO.md");
    expect(fileRef?.className).toContain("max-w-[14rem]");
    expect(fileRef?.className).toContain("min-w-0");
    expect(fileRef?.className).toContain("overflow-hidden");
    expect(fileRef?.className).not.toContain("my-0.5");
    expect(fileRef?.className).toContain("py-[0.08em]");
    expect(fileRef?.className).toContain("leading-[1.18]");
    expect(fileRef?.className).toContain("align-baseline");
    expect(fileRef?.className).toContain("bg-primary-50/70");
    expect(fileRef?.className).toContain("text-primary-700");
    expect(fileRef?.className).toContain("ring-primary-200/80");
    expect(fileRef?.className).toContain("hover:bg-primary-100/80");
    expect(fileRef?.className).not.toContain("bg-slate-100");
    expect(fileRef?.querySelector("span")?.className).toContain("truncate");

    const codeRefs = Array.from(container.querySelectorAll('[data-testid="chat-message-inline-code"]'));
    expect(codeRefs.map((entry) => entry.textContent?.trim())).toEqual(["pnpm test", "@octo"]);
    codeRefs.forEach((entry) => {
      expect(entry.className).not.toContain("my-0.5");
      expect(entry.className).toContain("py-[0.04em]");
      expect(entry.className).toContain("leading-[1.18]");
      expect(entry.getAttribute("data-code-layout")).toBe("inline");
      expect(entry.className).toContain("align-baseline");
      expect(entry.className).toContain("bg-slate-950/[0.025]");
      expect(entry.className).not.toContain("shadow-");
      expect(entry.className).not.toContain("ring-");
      expect(entry.className).not.toContain("bg-slate-100");
      expect(entry.className).not.toContain("text-primary-700");
    });
    expect(container.querySelector('[data-testid="chat-message-inline-reference"]')).toBeNull();

    fileRef?.click();

    expect(requestUrlPush).toHaveBeenCalledTimes(1);
    expect(openPanelTab).toHaveBeenCalledWith("code");
    expect((window as typeof window & { __INSTAFY_PENDING_OPEN_WORKSPACE_FILE__?: unknown }).__INSTAFY_PENDING_OPEN_WORKSPACE_FILE__).toEqual({
      path: "TODO.md",
      projectId: "project-1",
      returnTarget: "assistant",
    });
  });

  it("contains a long inline command without adding punctuation to its copyable text", async () => {
    const command = 'node ./tools/check.mjs --workspace "./demo project" --filter "reader layout" --report ./artifacts/result.json';
    await act(async () => {
      root.render(<MessageContent content={`Run \`${command}\`, then read the result.`} />);
    });

    const code = container.querySelector('[data-testid="chat-message-inline-code"]');
    expect(code?.getAttribute("data-code-layout")).toBe("block");
    expect(code?.textContent).toBe(command);
    expect(code?.closest('[data-testid="chat-message-chip-glue"]')).toBeNull();
    expect(container.textContent).toBe(`Run ${command}, then read the result.`);
    // Keep valid phrasing content inside the original paragraph.
    expect(code?.parentElement?.getAttribute("data-testid")).toBe("chat-message-long-code");
    expect(code?.parentElement?.textContent).toBe(`${command},`);
    expect(code?.parentElement?.parentElement?.tagName).toBe("P");
    expect(container.querySelector("p pre, p div")).toBeNull();
  });

  it("preserves newlines and spaces in a multiline inline snippet", async () => {
    const snippet = 'echo "first"\n  echo "second"';
    await act(async () => {
      root.render(<MessageContent content={`Inspect \`${snippet}\`.`} />);
    });
    const code = container.querySelector('[data-testid="chat-message-inline-code"]');
    expect(code?.getAttribute("data-code-layout")).toBe("block");
    expect(code?.textContent).toBe(snippet);
    expect(container.textContent).toBe(`Inspect ${snippet}.`);
  });

  it("keeps headings and list structure when long snippets appear inside emphasis or a list", async () => {
    const snippet = "value_".repeat(15);
    await act(async () => {
      root.render(<MessageContent content={`**Check \`${snippet}\` first.**\n\n- Inspect \`${snippet}\`.\n- Continue.`} />);
    });
    expect(container.querySelectorAll("h1, h2, h3")).toHaveLength(0);
    expect(container.querySelectorAll("li")).toHaveLength(2);
    expect(container.querySelector("strong code")?.textContent).toBe(snippet);
    expect(container.querySelector("li code")?.getAttribute("data-code-layout")).toBe("block");
    expect(container.querySelectorAll("pre")).toHaveLength(0);
  });

  it("renders a fenced code block after a paren-delimited ordered-list item", async () => {
    await act(async () => {
      root.render(
        <MessageContent content={"3) Command output:\n```text\nexample-user\nd3fdb3f\n```\n\nBOX OK"} />,
      );
    });

    const list = container.querySelector('[data-testid="chat-message-list"]');
    expect(list?.tagName).toBe("OL");
    expect(list?.getAttribute("start")).toBe("3");
    expect(list?.textContent?.trim()).toBe("Command output:");

    const codeBlock = container.querySelector('[data-testid="chat-message-code-block"]');
    expect(codeBlock?.tagName).toBe("PRE");
    expect(codeBlock?.getAttribute("data-code-language")).toBe("text");
    expect(codeBlock?.textContent).toBe("example-user\nd3fdb3f");

    expect(container.textContent).not.toContain("`");
    expect(container.textContent).toContain("BOX OK");
  });

  it("renders a fenced code block outside any list without regressions", async () => {
    await act(async () => {
      root.render(<MessageContent content={"Before\n```json\n{ \"ok\": true }\n```\nAfter"} />);
    });

    const codeBlock = container.querySelector('[data-testid="chat-message-code-block"]');
    expect(codeBlock?.getAttribute("data-code-language")).toBe("json");
    expect(codeBlock?.textContent).toBe('{ "ok": true }');
    expect(container.textContent).not.toContain("```");
    expect(container.textContent).toContain("Before");
    expect(container.textContent).toContain("After");
  });

  it("pauses only the offscreen sweep and keeps the growing draft and word arrivals live", async () => {
    let deliver!: (entries: { isIntersecting: boolean }[]) => void;
    const disconnect = vi.fn();
    vi.stubGlobal("IntersectionObserver", class {
      constructor(callback: typeof deliver) { deliver = callback; }
      observe() {}
      disconnect = disconnect;
    });
    try {
      const render = (content: string, draft = true) => act(async () => {
        root.render(<MessageContent isReplyDraft={draft} content={content} />);
      });
      await render("Answer");
      const tail = container.querySelector<HTMLElement>(".chat-reply-tail")!;
      deliver([{ isIntersecting: false }]);
      expect(tail.style.animationPlayState).toBe("paused");
      await render("Answer grows");
      expect(tail.textContent).toBe("Answer grows");
      expect(tail.style.animationPlayState).toBe("paused");
      expect(tail.querySelector("span")!.style.animationPlayState).toBe("");
      deliver([{ isIntersecting: true }]);
      expect(tail.style.animationPlayState).toBe("");
      await render("Answer grows", false);
      expect(disconnect).toHaveBeenCalledOnce();
      expect(container.querySelector(".chat-reply-tail")).toBeNull();
      expect(container.textContent).toContain("Answer grows");
    } finally { vi.unstubAllGlobals(); }
  });

  it("reuses completed inline text only while the draft and mention rules allow it", async () => {
    const tokenize = vi.spyOn(dialect, "tokenizeChatLine");
    const start = "Ask @clarity for **help**";
    const handles = ["clarity"];
    const render = (content: string, mentions = handles) => act(async () => {
      root.render(<MessageContent isReplyDraft content={content} mentionableAgentHandles={mentions} />);
    });
    try {
      await render(start + "\n\n**Answer");
      expect(container.querySelector('[data-testid="chat-agent-mention"]')?.textContent).toBe("@clarity");
      expect(container.querySelector(".chat-reply-tail")?.textContent).toBe("Answer");
      tokenize.mockClear();
      await render(start + "\n\n**Answer grows**");
      expect(tokenize.mock.calls.some(([line]) => line === start)).toBe(false);
      expect(container.querySelector(".chat-reply-tail")?.textContent).toBe("Answer grows");
      await render(start + "\n\nRevised", []);
      expect(container.querySelector('[data-testid="chat-agent-mention"]')).toBeNull();
      await render("Replaced\n\n" + start);
      expect(container.textContent).not.toContain("Revised");
      expect(container.querySelector(".chat-reply-tail")?.textContent).toBe("help");
      await render("Name | Count\n--- | ---\nA | 1");
      expect(container.querySelector("table")?.textContent).toContain("Count");
      expect(container.querySelectorAll("p")).toHaveLength(0);
    } finally {
      tokenize.mockRestore();
    }
  });

  it("keeps the previous line shimmering until a bold heading has text", async () => {
    for (const marker of ["*", "**"]) {
      await act(async () => root.render(<MessageContent isReplyDraft content={`Afternoon sky.\n\n${marker}`} />));
      expect(container.querySelectorAll("p")).toHaveLength(1);
      expect(container.querySelector(".chat-reply-tail")?.textContent).toBe("Afternoon sky.");
    }
  });

  it("waits for the heading text before moving the shimmer to its line", async () => {
    for (const tail of ["#", "## ", "\n  ###### "]) {
      await act(async () => root.render(<MessageContent isReplyDraft content={`Afternoon sky.\n${tail}`} />));
      expect(container.textContent).toBe("Afternoon sky.");
      expect(container.querySelector(".chat-reply-tail")?.textContent).toBe("Afternoon sky.");
    }
    await act(async () => root.render(<MessageContent isReplyDraft content={"Afternoon sky.\n## Cycling"} />));
    expect(container.querySelector("h2 .chat-reply-tail")?.textContent).toBe("Cycling");
  });

  it.each([
    ["#42", "#42"], ["Issue #", "Issue #"], ["#######", "#######"], ["#\n", "#"], ["```sh\n#", "#"],
    ["-5", "-5"], ["---", "---"], ["-\n", "-"], ["```sh\n-", "-"],
  ])("preserves literal markers in a draft ending in %j", async (content, expected) => {
    await act(async () => root.render(<MessageContent isReplyDraft content={content} />));
    expect(container.textContent).toBe(expected);
  });

  it.each(["#", "-"])("preserves %j when a reply stops or finishes", async marker => {
    for (const props of [{ isStoppedReply: true }, { isAssistantReply: true }]) {
      await act(async () => root.render(<MessageContent {...props} content={marker} />));
      expect(container.textContent).toBe(marker);
    }
  });

  it("keeps a live numbered title shimmering when WebKit treats digits as non-words", async () => {
    const segments = new Intl.Segmenter(undefined, { granularity: "word" }).segment("9.");
    const containing = segments.containing.bind(segments);
    vi.spyOn(segments, "containing").mockImplementation(index => ({ ...containing(index)!, isWordLike: false }));
    const segment = vi.spyOn(Intl.Segmenter.prototype, "segment").mockReturnValue(segments);
    try {
      await act(async () => root.render(<MessageContent isReplyDraft content="**9." />));
      expect(container.querySelector("strong .chat-reply-tail")?.textContent).toBe("9.");
    } finally {
      segment.mockRestore();
    }
  });

  it("keeps a possible first marker visible with list spacing only while its line is open", async () => {
    const renderTail = async (tail: string, props: Partial<React.ComponentProps<typeof MessageContent>> = { isReplyDraft: true }) => {
      await act(async () => {
        root.render(<MessageContent {...props} content={`Island birds\n\n${tail}`} />);
      });
      return container.querySelector("p:last-child");
    };
    for (const marker of ["1", "1.", "1. ", "1)"]) {
      const paragraph = await renderTail(marker);
      expect(paragraph?.textContent).toBe(marker.trim());
      expect(paragraph?.className).toContain("mt-2");
    }
    await renderTail("1. Atlantic");
    expect(container.querySelector("ol li .chat-reply-tail")?.textContent).toBe("Atlantic");

    for (const number of ["1.5", "2026", "1 more", "1.\n", "1\n  "]) {
      expect((await renderTail(number))?.className).toContain("mt-4");
    }
    for (const props of [{ isStoppedReply: true }, { isAssistantReply: true }]) {
      expect((await renderTail("1.", props))?.className).toContain("mt-4");
    }
  });

  it("keeps the previous item shimmering until a new bullet has text", async () => {
    for (const marker of ["-", "- ", "- *", "- **", "  - **", "\n* **"]) {
      await act(async () => root.render(<MessageContent isReplyDraft content={`- Puffin\n${marker}`} />));
      expect(container.querySelector("p")).toBeNull();
      expect(container.querySelectorAll("li")).toHaveLength(1);
      expect(container.querySelector("li .chat-reply-tail")?.textContent).toBe("Puffin");
    }
    await act(async () => root.render(<MessageContent isReplyDraft content={"- Puffin\n- **Gannet"} />));
    expect(container.querySelectorAll("li")).toHaveLength(2);
    expect(container.querySelector("li strong .chat-reply-tail")?.textContent).toBe("Gannet");
  });

  it("holds the next numbered marker until its text arrives without flashing a paragraph", async () => {
    for (const marker of ["2", "2.", "2. "]) {
      await act(async () => {
        root.render(<MessageContent isReplyDraft content={`1. Puffin\n\n${marker}`} />);
      });
      expect(container.querySelector("p")).toBeNull();
      expect(container.querySelector("li .chat-reply-tail")?.textContent).toBe("Puffin");
    }
    await act(async () => {
      root.render(<MessageContent isReplyDraft content={"1. Puffin\n\n2. Gannet"} />);
    });
    expect(container.querySelectorAll("li")).toHaveLength(2);
    expect(container.querySelector("li .chat-reply-tail")?.textContent).toBe("Gannet");
  });

  it("counts outer items through sublists and preserves numbers outside the live marker", async () => {
    const list = "8) Birds\n   - Puffin\n9) Fish\n";
    for (const marker of ["1", "10", "10)"]) {
      await act(async () => {
        root.render(<MessageContent isReplyDraft content={list + marker} />);
      });
      expect(container.querySelector("p")).toBeNull();
      expect(container.querySelector("ol ul li")?.textContent).toBe("Puffin");
    }
    for (const tail of ["11", "10.5", "10\n", "10\n  "]) {
      await act(async () => {
        root.render(<MessageContent isReplyDraft content={list + tail} />);
      });
      expect(container.querySelector("p")?.textContent).toBe(tail.trim());
    }
    for (const props of [{ isStoppedReply: true }, { isAssistantReply: true }]) {
      await act(async () => {
        root.render(<MessageContent {...props} content={list + "10)"} />);
      });
      expect(container.querySelector("p")?.textContent).toBe("10)");
    }
  });

  it("styles a growing list title before its closing stars arrive", async () => {
    for (const title of ["*", "**", "**Sunset", "**Sunset Spin*", "**Sunset Spin**"]) {
      await act(async () => {
        root.render(<MessageContent isReplyDraft content={`1. Ride\n2. ${title}`} />);
      });
      const item = container.querySelector("li:last-child");
      expect(item?.textContent).toBe(title.replaceAll("*", ""));
      if (title.includes("Sunset")) {
        expect(item?.querySelector("strong .chat-reply-tail")?.textContent).toBe(item?.textContent);
      }
    }
    await act(async () => {
      root.render(<MessageContent isAssistantReply content={"1. Ride\n2. **Sunset Spin"} />);
    });
    expect(container.querySelector("li:last-child")?.textContent).toBe("**Sunset Spin");
  });

  it("renders reply headings and italics while leaving code and literal symbols alone", async () => {
    const content = "# Garden guide\n*General tips.*\n### Easiest tasks\n#42, 2 * 3 * 4, *.ts and `**raw**`\n```\n# *code*\n```";
    await act(async () => {
      root.render(<MessageContent isAssistantReply content={content} />);
    });
    expect(container.querySelector("h1")?.textContent).toBe("Garden guide");
    expect(container.querySelector("em")?.textContent).toBe("General tips.");
    expect(container.querySelector("h3")?.textContent).toBe("Easiest tasks");
    expect(container.textContent).toContain("#42, 2 * 3 * 4, *.ts and **raw**");
    expect(container.querySelector("pre")?.textContent).toBe("# *code*");
  });

  it("renders strong markdown without leaking markers outside inline code", async () => {
    await act(async () => {
      root.render(
        <MessageContent
          content={"**Findings**\nThe **codec-audit** lane found `bigint.ts:15`; keep `**literal**` as code."}
          projectId="project-1"
        />,
      );
    });

    const strongEntries = Array.from(container.querySelectorAll("strong"));
    expect(strongEntries.map((entry) => entry.textContent?.trim())).toEqual(["Findings", "codec-audit"]);
    expect(strongEntries[0]?.className).toContain("font-semibold");
    expect(container.textContent).not.toContain("**Findings**");
    expect(container.textContent).not.toContain("**codec-audit**");

    const fileRef = container.querySelector('[data-testid="chat-message-file-reference-inline"]') as HTMLButtonElement | null;
    expect(fileRef?.textContent?.trim()).toBe("bigint.ts:15");

    const codeRefs = Array.from(container.querySelectorAll('[data-testid="chat-message-inline-code"]'));
    expect(codeRefs.map((entry) => entry.textContent?.trim())).toEqual(["**literal**"]);
  });

  it("writes out the host of an unapproved link, so a label cannot stand in for it", async () => {
    await act(async () => {
      root.render(
        <MessageContent content={"Read [the docs](https://example.com/docs) and keep `[literal](https://example.com/raw)` as code."} />,
      );
    });

    const links = Array.from(container.querySelectorAll('[data-testid="chat-message-link"]'));
    expect(links).toHaveLength(1);
    // A "clean labeled link" is the phishing shape: chat text arrives from a
    // model that reads packs fetched from arbitrary repositories, and a label
    // is whatever the pack felt like writing. The host goes beside it.
    expect(links[0]?.textContent?.trim()).toBe("the docs(example.com)");
    expect(links[0]?.getAttribute("data-link-known")).toBe("false");
    expect(links[0]?.getAttribute("href")).toBe("https://example.com/docs");
    expect(links[0]?.getAttribute("target")).toBe("_blank");
    expect(links[0]?.getAttribute("title")).toBe("https://example.com/docs");
    expect(container.textContent).not.toContain("[the docs]");
    expect(container.textContent).not.toContain("(https://example.com/docs)");

    const codeRefs = Array.from(container.querySelectorAll('[data-testid="chat-message-inline-code"]'));
    expect(codeRefs.map((entry) => entry.textContent?.trim())).toEqual(["[literal](https://example.com/raw)"]);
  });

  it("lets an approved host wear its mark instead of its address", async () => {
    await act(async () => {
      root.render(
        <MessageContent content={"Open [your connections](https://www.notion.so/developers/connections)."} />,
      );
    });

    const link = container.querySelector('[data-testid="chat-message-link"]');
    expect(link?.getAttribute("data-link-known")).toBe("true");
    expect(link?.getAttribute("data-link-host")).toBe("notion.so");
    // The mark says Notion, so the address does not have to.
    expect(link?.textContent?.trim()).toBe("your connections");
    expect(container.querySelector('[data-testid="chat-message-link-host"]')).toBeNull();
  });

  it("treats a look-alike host as the stranger it is", async () => {
    await act(async () => {
      root.render(
        <MessageContent
          content={"Open [Notion](https://notion.so.evil.test/verify) and [Notion](https://evilnotion.so/verify)."}
        />,
      );
    });

    const links = Array.from(container.querySelectorAll('[data-testid="chat-message-link"]'));
    expect(links).toHaveLength(2);
    // Ending with the same letters is not the same host. Both wear no mark and
    // both say where they actually go.
    expect(links.map((entry) => entry.getAttribute("data-link-known"))).toEqual(["false", "false"]);
    expect(container.textContent).toContain("(notion.so.evil.test)");
    expect(container.textContent).toContain("(evilnotion.so)");
  });

  it("does not make an unparseable or non-web link pressable", async () => {
    await act(async () => {
      root.render(<MessageContent content={"Try [this](javascript:alert(1)) instead."} />);
    });

    expect(container.querySelector('[data-testid="chat-message-link"]')).toBeNull();
  });

  it("renders a markdown link to a workspace file as one file chip without leaking link syntax", async () => {
    await act(async () => {
      root.render(<MessageContent content={"Created [`qa-notes.md`](`qa-notes.md`)."} projectId="project-1" />);
    });

    const fileRefs = Array.from(
      container.querySelectorAll('[data-testid="chat-message-file-reference-inline"]'),
    ) as HTMLButtonElement[];
    expect(fileRefs).toHaveLength(1);
    expect(fileRefs[0]?.getAttribute("aria-label")).toBe("Open workspace file: qa-notes.md");
    expect(container.textContent).not.toContain("[");
    expect(container.textContent).not.toContain("](");
    expect(container.textContent).not.toContain("`");

    fileRefs[0]?.click();

    expect(openPanelTab).toHaveBeenCalledWith("code");
    expect((window as typeof window & { __INSTAFY_PENDING_OPEN_WORKSPACE_FILE__?: unknown }).__INSTAFY_PENDING_OPEN_WORKSPACE_FILE__).toEqual({
      path: "qa-notes.md",
      projectId: "project-1",
      returnTarget: "assistant",
    });
  });

  it("renders GitHub PR and issue URLs as compact chips while other URLs stay plain links", async () => {
    await act(async () => {
      root.render(
        <MessageContent content="Opened https://github.com/instafy-dev/instafy/pull/551. Tracked in https://github.com/instafy-dev/instafy/issues/173 and https://example.com/docs." />,
      );
    });

    const chips = Array.from(
      container.querySelectorAll('[data-testid="chat-message-github-reference"]'),
    ) as HTMLAnchorElement[];
    expect(chips).toHaveLength(2);
    expect(chips.map((chip) => chip.textContent?.trim())).toEqual([
      "instafy-dev/instafy#551",
      "instafy-dev/instafy#173",
    ]);
    expect(chips.map((chip) => chip.getAttribute("data-github-ref-kind"))).toEqual(["pull", "issue"]);
    expect(chips[0]?.getAttribute("href")).toBe("https://github.com/instafy-dev/instafy/pull/551");
    expect(chips[0]?.getAttribute("title")).toBe("https://github.com/instafy-dev/instafy/pull/551");
    expect(chips[0]?.getAttribute("target")).toBe("_blank");
    expect(chips[0]?.getAttribute("rel")).toBe("noopener noreferrer");
    expect(chips[0]?.querySelector('[data-testid="chat-message-github-reference-glyph"]')).not.toBeNull();
    // The chip elides the raw URL but keeps the trailing punctuation as prose.
    expect(container.textContent).not.toContain("https://github.com/instafy-dev/instafy/pull/551");
    expect(container.textContent).toContain("instafy-dev/instafy#551.");

    const links = Array.from(container.querySelectorAll('[data-testid="chat-message-link"]'));
    expect(links).toHaveLength(1);
    expect(links[0]?.getAttribute("href")).toBe("https://example.com/docs");
  });

  it("renders simple markdown lists as compact semantic lists", async () => {
    await act(async () => {
      root.render(
        <MessageContent
          content={"Summary:\n- Inspect `TODO.md`\n- Run checks\n\n1. First result\n2. Second result"}
          projectId="project-1"
        />,
      );
    });

    const lists = Array.from(container.querySelectorAll('[data-testid="chat-message-list"]'));
    expect(lists).toHaveLength(2);
    expect(lists[0]?.tagName).toBe("UL");
    expect(lists[1]?.tagName).toBe("OL");
    expect(lists[0]?.className).toContain("space-y-0.5");
    expect(lists[0]?.querySelectorAll("li")).toHaveLength(2);
    expect(lists[1]?.querySelectorAll("li")).toHaveLength(2);

    const fileRef = container.querySelector('[data-testid="chat-message-file-reference-inline"]') as HTMLButtonElement | null;
    expect(fileRef?.textContent?.trim()).toBe("TODO.md");
    expect(fileRef?.getAttribute("title")).toBe("TODO.md");
  });

  it("renders bulleted sublists nested inside their ordered parent item", async () => {
    await act(async () => {
      root.render(
        <MessageContent
          content={"1. First step\n   - detail a\n   - detail b\n2. Second step"}
          projectId="project-1"
        />,
      );
    });

    const list = container.querySelector('[data-testid="chat-message-list"]');
    expect(list?.tagName).toBe("OL");
    // Ordered markers carry sequence, so they read a shade darker than bullets.
    expect(list?.className).toContain("marker:text-slate-500");
    const topLevelItems = Array.from(list?.children ?? []);
    expect(topLevelItems).toHaveLength(2);

    const sublist = topLevelItems[0]?.querySelector('[data-testid="chat-message-sublist"]');
    expect(sublist?.tagName).toBe("UL");
    expect(sublist?.getAttribute("data-list-depth")).toBe("1");
    // Nested bullets step to circle and indent one fixed step under the item.
    expect(sublist?.className).toContain("[list-style-type:circle]");
    expect(sublist?.className).toContain("pl-5");
    // The sublist keeps the sibling half-step rhythm so the indent groups it.
    expect(sublist?.className).toContain("mt-0.5");
    expect(sublist?.className).not.toContain("mt-1");
    expect(Array.from(sublist?.querySelectorAll("li") ?? []).map((item) => item.textContent)).toEqual([
      "detail a",
      "detail b",
    ]);
    expect(topLevelItems[1]?.querySelector('[data-testid="chat-message-sublist"]')).toBeNull();
  });

  it("nests unindented bullets after an ordered item the way the real agent thread writes them", async () => {
    await act(async () => {
      root.render(
        <MessageContent
          content={
            "1. Persistent-context skills starting with `autofix-`:\n- `autofix-bugfix`: land a fix\n- `autofix-triage`: sort reports\n2. Done."
          }
          projectId="project-1"
        />,
      );
    });

    const lists = Array.from(container.querySelectorAll('[data-testid="chat-message-list"]'));
    expect(lists).toHaveLength(1);
    expect(lists[0]?.tagName).toBe("OL");
    const topLevelItems = Array.from(lists[0]?.children ?? []);
    expect(topLevelItems).toHaveLength(2);
    const sublist = topLevelItems[0]?.querySelector('[data-testid="chat-message-sublist"]');
    expect(sublist?.tagName).toBe("UL");
    expect(sublist?.getAttribute("data-list-depth")).toBe("1");
    expect(sublist?.className).toContain("[list-style-type:circle]");
    expect(Array.from(sublist?.querySelectorAll("li") ?? []).map((item) => item.textContent)).toEqual([
      "autofix-bugfix: land a fix",
      "autofix-triage: sort reports",
    ]);
    expect(topLevelItems[1]?.textContent).toBe("Done.");
  });

  it("glues an inline chip to the punctuation that follows it so it cannot wrap alone", async () => {
    await act(async () => {
      root.render(
        <MessageContent
          content={"First bullet under `Identity, repos, ground rules` in `AGENTS.md`: keep it green with `pnpm test`."}
          projectId="project-1"
        />,
      );
    });

    const glued = Array.from(container.querySelectorAll('[data-testid="chat-message-chip-glue"]'));
    expect(glued).toHaveLength(2);
    expect(glued[0]?.className).toContain("whitespace-nowrap");
    expect(glued[1]?.className).toContain("max-w-full");
    expect(glued[1]?.className).toContain("whitespace-pre-wrap");
    // The workspace-file chip carries its trailing colon inside the no-break span.
    expect(glued[0]?.querySelector('[data-testid="chat-message-file-reference-inline"]')?.textContent?.trim()).toBe(
      "AGENTS.md",
    );
    expect(glued[0]?.textContent).toBe("AGENTS.md:");
    // The inline-code chip carries its trailing period the same way.
    expect(glued[1]?.querySelector('[data-testid="chat-message-inline-code"]')?.textContent).toBe("pnpm test");
    expect(glued[1]?.textContent).toBe("pnpm test.");
    // A chip followed by a space stays unwrapped, and the prose around it is intact.
    const inlineCode = Array.from(container.querySelectorAll('[data-testid="chat-message-inline-code"]'));
    expect(inlineCode.map((entry) => entry.textContent)).toEqual(["Identity, repos, ground rules", "pnpm test"]);
    expect(inlineCode[0]?.parentElement?.getAttribute("data-testid")).not.toBe("chat-message-chip-glue");
    expect(container.textContent).toBe(
      "First bullet under Identity, repos, ground rules in AGENTS.md: keep it green with pnpm test.",
    );
  });

  it("glues a conversation-reference and a GitHub-reference chip to their trailing punctuation too", async () => {
    resolveConversationByController.mockReturnValue(null);
    await act(async () => {
      root.render(
        <MessageContent
          content={
            "See [[thread:thread-controller-123|design pass]]: it landed. Tracked in https://github.com/instafy-dev/instafy/pull/551."
          }
        />,
      );
    });

    const glued = Array.from(container.querySelectorAll('[data-testid="chat-message-chip-glue"]'));
    expect(glued).toHaveLength(2);
    glued.forEach((entry) => {
      expect(entry.className).toContain("whitespace-nowrap");
    });
    // The conversation-reference chip carries its trailing colon inside the no-break span.
    expect(glued[0]?.querySelector('[data-testid="chat-message-inline-reference"]')?.textContent).toBe(
      "design pass",
    );
    expect(glued[0]?.textContent).toBe("design pass:");
    // The github-reference chip carries its trailing period the same way.
    expect(glued[1]?.querySelector('[data-testid="chat-message-github-reference"]')?.textContent?.trim()).toBe(
      "instafy-dev/instafy#551",
    );
    expect(glued[1]?.textContent).toBe("instafy-dev/instafy#551.");
  });

  it("keeps a fenced block inside a list item on the item's indent", async () => {
    await act(async () => {
      root.render(
        <MessageContent content={"1. Run the check:\n   ```sh\n   pnpm test\n   ```\n2. Ship it"} />,
      );
    });

    const codeBlock = container.querySelector('[data-testid="chat-message-code-block"]');
    expect(codeBlock?.getAttribute("data-in-list-item")).toBe("true");
    expect(codeBlock?.className).toContain("ml-5");
    expect(codeBlock?.textContent).toBe("pnpm test");
  });

  it("keeps long reference labels compact and reports refs that cannot be resolved", async () => {
    resolveConversationByController.mockReturnValue(null);
    const longLabel = "The very long linked agent thread title that should not stretch the chat bubble indefinitely";

    await act(async () => {
      root.render(<MessageContent content={`See [[thread:missing-controller-thread|${longLabel}]].`} />);
    });

    const ref = container.querySelector('[data-testid="chat-message-inline-reference"]') as HTMLButtonElement | null;
    expect(ref).not.toBeNull();
    expect(ref?.disabled).toBe(false);
    expect(ref?.getAttribute("title")).toBe(
      `Referenced thread is unavailable: ${longLabel}\nStable thread id: missing-controller-thread`,
    );
    expect(ref?.className).toContain("mx-0.5");
    expect(ref?.className).toContain("gap-1.5");
    expect(ref?.className).toContain("bg-primary-500/10");
    expect(ref?.className).toContain("cursor-pointer");
    expect(ref?.className).toContain("opacity-80");
    expect(ref?.className).toContain("focus:outline-none");
    expect(ref?.className).toContain("focus-visible:ring-2");
    expect(ref?.querySelector('[data-testid="chat-message-inline-reference-icon"]')).not.toBeNull();
    expect(ref?.querySelector("span")?.className).toContain("truncate");
    expect(ref?.querySelector("span")?.className).toContain("block");

    ref?.click();

    expect(requestUrlPush).not.toHaveBeenCalled();
    expect(openConversationTab).not.toHaveBeenCalled();
    expect(showStatusMock).toHaveBeenCalledWith(
      `That thread reference is not available here: ${longLabel}.`,
      "info",
      3500,
      { forceVisible: true },
    );
  });

  it("keeps long workspace file references from widening the chat column", async () => {
    const longPath = "repos/instafy-dev-demo/firmware/esp32/rust/src/runtime_telemetry.rs";

    await act(async () => {
      root.render(<MessageContent content={`Inspect \`${longPath}\` before editing.`} projectId="project-1" />);
    });

    const fileRef = container.querySelector('[data-testid="chat-message-file-reference-inline"]') as HTMLButtonElement | null;
    expect(fileRef).not.toBeNull();
    // The folder inside the imported repo shows, never the repos/<repo>/ prefix.
    expect(fileRef?.textContent?.trim()).toBe("…/rust/src/runtime_telemetry.rs");
    expect(fileRef?.textContent).not.toContain("instafy-dev-demo");
    expect(fileRef?.getAttribute("title")).toBe(
      `firmware/esp32/rust/src/runtime_telemetry.rs - Imported repo: instafy-dev-demo. Workspace path: ${longPath}`,
    );
    expect(fileRef?.getAttribute("aria-label")).toBe(
      "Open workspace file: firmware/esp32/rust/src/runtime_telemetry.rs in imported repo instafy-dev-demo",
    );
    expect(fileRef?.className).toContain("min-w-0");
    expect(fileRef?.className).toContain("overflow-hidden");

    // A long folder gives way first: it shrinks and clips, the name does not.
    const label = fileRef?.querySelector("span");
    expect(label?.className).toContain("min-w-0");
    expect(label?.className).toContain("max-w-full");
    const folder = fileRef?.querySelector('[data-testid="chat-message-file-reference-folder"]');
    expect(folder?.textContent).toBe("…/rust/src/");
    expect(folder?.className.split(" ")).toEqual(expect.arrayContaining(["min-w-0", "truncate"]));
    const name = fileRef?.querySelector('[data-testid="chat-message-file-reference-name"]');
    expect(name?.textContent).toBe("runtime_telemetry.rs");
    expect(name?.className.split(" ")).toEqual(expect.arrayContaining(["flex-none", "max-w-full", "truncate"]));
  });

  it("preserves line suffixes in compact workspace file labels", async () => {
    const longPathWithLine = "repos/instafy-dev-demo/firmware/esp32/rust/src/esp_idf_backend.rs:42";

    await act(async () => {
      root.render(<MessageContent content={`Open ${longPathWithLine}.`} projectId="project-1" />);
    });

    const fileRef = container.querySelector('[data-testid="chat-message-file-reference-inline"]') as HTMLButtonElement | null;
    expect(fileRef).not.toBeNull();
    expect(fileRef?.querySelector('[data-testid="chat-message-file-reference-folder"]')?.textContent).toBe(
      "…/rust/src/",
    );
    expect(fileRef?.querySelector('[data-testid="chat-message-file-reference-name"]')?.textContent).toBe(
      "esp_idf_backend.rs:42",
    );
    expect(fileRef?.getAttribute("title")).toBe(
      `firmware/esp32/rust/src/esp_idf_backend.rs:42 - Imported repo: instafy-dev-demo. Workspace path: ${longPathWithLine}`,
    );
    expect(fileRef?.getAttribute("data-workspace-path")).toBe(
      "repos/instafy-dev-demo/firmware/esp32/rust/src/esp_idf_backend.rs",
    );

    fileRef?.click();

    expect(requestUrlPush).toHaveBeenCalledTimes(1);
    expect(openPanelTab).toHaveBeenCalledWith("code");
    expect((window as typeof window & { __INSTAFY_PENDING_OPEN_WORKSPACE_FILE__?: unknown }).__INSTAFY_PENDING_OPEN_WORKSPACE_FILE__).toEqual({
      line: 42,
      path: "repos/instafy-dev-demo/firmware/esp32/rust/src/esp_idf_backend.rs",
      projectId: "project-1",
      returnTarget: "assistant",
    });
  });

  it("compacts absolute runtime workspace paths and opens the relative workspace target", async () => {
    const absolutePath =
      "/workspace/ba4d6198-fc9a-4b34-b39a-d5db02199172/shared/final-matrix-borsh-20260531a/source/borsh-ts/packages/borsh/src/index.ts:28";
    const relativePath =
      "shared/final-matrix-borsh-20260531a/source/borsh-ts/packages/borsh/src/index.ts";

    await act(async () => {
      root.render(<MessageContent content={`Inspect \`${absolutePath}\` before editing.`} projectId="project-1" />);
    });

    const fileRef = container.querySelector('[data-testid="chat-message-file-reference-inline"]') as HTMLButtonElement | null;
    expect(fileRef).not.toBeNull();
    expect(fileRef?.querySelector('[data-testid="chat-message-file-reference-folder"]')?.textContent).toBe(
      "…/borsh/src/",
    );
    expect(fileRef?.querySelector('[data-testid="chat-message-file-reference-name"]')?.textContent).toBe(
      "index.ts:28",
    );
    expect(fileRef?.getAttribute("title")).toBe(`${relativePath}:28 - Original path: ${absolutePath}`);
    expect(fileRef?.getAttribute("aria-label")).toBe(`Open workspace file: ${relativePath}:28`);
    expect(fileRef?.getAttribute("data-workspace-path")).toBe(relativePath);

    fileRef?.click();

    expect(requestUrlPush).toHaveBeenCalledTimes(1);
    expect(openPanelTab).toHaveBeenCalledWith("code");
    expect((window as typeof window & { __INSTAFY_PENDING_OPEN_WORKSPACE_FILE__?: unknown }).__INSTAFY_PENDING_OPEN_WORKSPACE_FILE__).toEqual({
      line: 28,
      path: relativePath,
      projectId: "project-1",
      returnTarget: "assistant",
    });
  });

  it("shows imported repo provenance in workspace file previews", async () => {
    const importedPath = "repos/instafy-dev-demo/docs/handoff/current-state.md";
    readWorkspaceFile.mockResolvedValue({
      path: importedPath,
      size: 36,
      encoding: "base64",
      mimeType: "text/markdown",
      contentBase64: "",
      contentText: "line 1\nline 2\nline 3\nline 4\nline 5\nline 6\nline 7",
      isText: true,
    });

    await act(async () => {
      root.render(<MessageContent content={`Inspect ${importedPath}:4 before editing.`} projectId="project-1" />);
    });

    const fileRef = container.querySelector('[data-testid="chat-message-file-reference-inline"]') as HTMLButtonElement | null;
    expect(fileRef).not.toBeNull();
    expect(fileRef?.querySelector('[data-testid="chat-message-file-reference-folder"]')?.textContent).toBe(
      "docs/handoff/",
    );
    expect(fileRef?.querySelector('[data-testid="chat-message-file-reference-name"]')?.textContent).toBe(
      "current-state.md:4",
    );

    await act(async () => {
      fileRef?.parentElement?.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      await new Promise((resolve) => window.setTimeout(resolve, 260));
      await Promise.resolve();
    });

    const preview = document.querySelector('[data-testid="chat-message-file-reference-preview"]');
    expect(preview?.textContent).toContain("docs/handoff/current-state.md:4");
    expect(preview?.textContent).toContain("Imported repo: instafy-dev-demo");
    expect(preview?.textContent).not.toContain("text/markdown");
    expect(preview?.textContent).not.toContain("bytes");
    expect(preview?.querySelector('[data-line-number="4"]')?.className).toContain("bg-primary-50");
    expect(readWorkspaceFile).toHaveBeenCalledWith({
      projectId: "project-1",
      path: importedPath,
      runtimeId: null,
      timeoutMs: 5000,
      signal: expect.any(AbortSignal),
    });
  });

  it("shows the useful end of long preview paths without noisy file metadata", async () => {
    const sourcePath = "sources/borsh-plan-first-1779940288109/packages/borsh/src/bigint.ts";
    const contentText = Array.from({ length: 22 }, (_, index) => {
      if (index === 11) {
        return "  return BigInt(`0x${hex}`);";
      }
      if (index === 14) {
        return "export function writeBufferLEBigInt(";
      }
      if (index === 15) {
        return "  num: bigint | number,";
      }
      return `Line ${index + 1}`;
    }).join("\n");
    readWorkspaceFile.mockResolvedValue({
      path: sourcePath,
      size: 4364,
      encoding: "base64",
      mimeType: "text/typescript",
      contentBase64: "",
      contentText,
      isText: true,
    });

    await act(async () => {
      root.render(<MessageContent content={`Inspect ${sourcePath}:15 before editing.`} projectId="project-1" />);
    });

    const fileRef = container.querySelector('[data-testid="chat-message-file-reference-inline"]') as HTMLButtonElement | null;
    expect(fileRef).not.toBeNull();

    await act(async () => {
      fileRef?.parentElement?.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      await new Promise((resolve) => window.setTimeout(resolve, 260));
    });

    const preview = document.querySelector('[data-testid="chat-message-file-reference-preview"]');
    const header = preview?.querySelector('[data-testid="chat-message-file-reference-preview-header"]');
    expect(header?.textContent).toBe("sources/…/packages/borsh/src/bigint.ts:15");
    expect(header?.getAttribute("title")).toBe(`${sourcePath}:15`);
    expect(preview?.textContent).not.toContain("text/typescript");
    expect(preview?.textContent).not.toContain("4,364 bytes");
    expect(preview?.textContent).not.toContain("preview truncated");
    const highlightedLine = preview?.querySelector('[data-line-number="15"]') as HTMLElement | null;
    expect(highlightedLine?.className).toContain("bg-primary-50");
    expect(highlightedLine?.style.gridTemplateColumns).toBe("2ch minmax(0, 1fr)");
    expect(
      Array.from(preview?.querySelectorAll('[data-syntax-kind="keyword"]') ?? []).map((entry) =>
        entry.textContent?.trim(),
      ),
    ).toContain("export");
    expect(preview?.querySelector('[data-syntax-kind="string"]')?.textContent).toBe("`0x${hex}`");
    expect(preview?.querySelector('[data-syntax-kind="type"]')?.textContent).toBe("BigInt");
  });

  it("keeps very long file names clipped while preserving the full path target", async () => {
    const longFileName =
      "generated_controller_snapshot_with_a_very_long_descriptive_filename_that_should_not_widen_chat.rs";
    const longPath = `repos/instafy-dev-demo/firmware/esp32/rust/src/${longFileName}`;

    await act(async () => {
      root.render(<MessageContent content={`Inspect ${longPath}.`} projectId="project-1" />);
    });

    const fileRef = container.querySelector('[data-testid="chat-message-file-reference-inline"]') as HTMLButtonElement | null;
    expect(fileRef).not.toBeNull();
    expect(fileRef?.getAttribute("title")).toBe(
      `firmware/esp32/rust/src/${longFileName} - Imported repo: instafy-dev-demo. Workspace path: ${longPath}`,
    );
    expect(fileRef?.getAttribute("aria-label")).toBe(
      `Open workspace file: firmware/esp32/rust/src/${longFileName} in imported repo instafy-dev-demo`,
    );
    expect(fileRef?.className).toContain("max-w-[14rem]");
    expect(fileRef?.className).toContain("overflow-hidden");
    // The name keeps its width and clips at the chip edge; the folder can
    // shrink to nothing beside it.
    const folder = fileRef?.querySelector('[data-testid="chat-message-file-reference-folder"]');
    expect(folder?.textContent).toBe("…/rust/src/");
    expect(folder?.className.split(" ")).toEqual(expect.arrayContaining(["min-w-0", "truncate"]));
    const name = fileRef?.querySelector('[data-testid="chat-message-file-reference-name"]');
    expect(name?.textContent).toBe(longFileName);
    expect(name?.className.split(" ")).toEqual(expect.arrayContaining(["flex-none", "max-w-full", "truncate"]));

    fileRef?.click();

    expect(requestUrlPush).toHaveBeenCalledTimes(1);
    expect(openPanelTab).toHaveBeenCalledWith("code");
    expect((window as typeof window & { __INSTAFY_PENDING_OPEN_WORKSPACE_FILE__?: unknown }).__INSTAFY_PENDING_OPEN_WORKSPACE_FILE__).toEqual({
      path: longPath,
      projectId: "project-1",
      returnTarget: "assistant",
    });
  });

  it("shows the folder before the file name in user and assistant file chips", async () => {
    const path = "notes/persistence-check.md";
    const userMessage: ChatMessage = {
      id: "user-file-chip",
      role: "user",
      content: `Did ${path} survive the restart?`,
      timestamp: Date.now(),
    };
    const assistantMessage: ChatMessage = {
      id: "assistant-file-chip",
      role: "assistant",
      content: `Yes, ${path} is still there.`,
      timestamp: Date.now(),
    };

    await act(async () => {
      root.render(
        <>
          <UserMessageBubble message={userMessage} />
          <AssistantMessageEntry message={assistantMessage} conversationMessages={[userMessage, assistantMessage]} />
        </>,
      );
    });

    const chips = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[data-testid="chat-message-file-reference-inline"]'),
    );
    expect(chips).toHaveLength(2);
    expect(chips[0]?.closest('[data-testid="chat-bubble-user"]')).not.toBeNull();
    expect(chips[1]?.closest('[data-testid="chat-bubble-assistant"]')).not.toBeNull();
    chips.forEach((chip) => {
      expect(chip.querySelector('[data-testid="chat-message-file-reference-folder"]')?.textContent).toBe("notes/");
      expect(chip.querySelector('[data-testid="chat-message-file-reference-name"]')?.textContent).toBe(
        "persistence-check.md",
      );
      // Read or copied, the chip gives the whole path.
      expect(chip.textContent).toBe(path);
      expect(chip.getAttribute("title")).toBe(path);
      expect(chip.getAttribute("aria-label")).toBe(`Open workspace file: ${path}`);
      expect(chip.getAttribute("data-workspace-path")).toBe(path);
    });
  });

  it("names the folder from a markdown link's destination, never its label", async () => {
    await act(async () => {
      root.render(<MessageContent content={"See [the note](notes/persistence-check.md)."} projectId="project-1" />);
    });

    const chip = container.querySelector('[data-testid="chat-message-file-reference-inline"]');
    expect(chip?.querySelector('[data-testid="chat-message-file-reference-folder"]')?.textContent).toBe("notes/");
    expect(chip?.querySelector('[data-testid="chat-message-file-reference-name"]')?.textContent).toBe(
      "persistence-check.md",
    );
    expect(container.textContent).not.toContain("the note");
  });

  it("keeps the two folders nearest the file and its line on the name", async () => {
    await act(async () => {
      root.render(<MessageContent content={"Check `a/b/c/d/file.ts:12` next."} projectId="project-1" />);
    });

    const chip = container.querySelector('[data-testid="chat-message-file-reference-inline"]');
    expect(chip?.querySelector('[data-testid="chat-message-file-reference-folder"]')?.textContent).toBe("…/c/d/");
    expect(chip?.querySelector('[data-testid="chat-message-file-reference-name"]')?.textContent).toBe("file.ts:12");
    expect(chip?.getAttribute("title")).toBe("a/b/c/d/file.ts:12");
  });

  it("shows only the name for a file at the workspace root", async () => {
    await act(async () => {
      root.render(<MessageContent content={"Read `TODO.md` and AGENTS.md first."} projectId="project-1" />);
    });

    const chips = Array.from(container.querySelectorAll('[data-testid="chat-message-file-reference-inline"]'));
    expect(chips.map((chip) => chip.textContent)).toEqual(["TODO.md", "AGENTS.md"]);
    chips.forEach((chip) => {
      expect(chip.querySelector('[data-testid="chat-message-file-reference-folder"]')).toBeNull();
      expect(chip.querySelector('[data-testid="chat-message-file-reference-name"]')?.className).toContain("truncate");
    });
  });

  it("names the file's folder in its action menu", async () => {
    await act(async () => {
      root.render(<MessageContent content="Inspect notes/persistence-check.md:3 again." projectId="project-1" />);
    });

    const chip = container.querySelector('[data-testid="chat-message-file-reference-inline"]');
    await act(async () => {
      chip?.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 80, clientY: 90 }));
    });

    const menu = document.querySelector('[data-testid="chat-message-file-reference-menu"]');
    expect(menu?.getAttribute("aria-label")).toBe("File actions for notes/persistence-check.md:3");
  });

  it("does not show a delayed hover preview over a file just opened in chat", async () => {
    vi.useFakeTimers();
    const open = vi.fn();
    await act(async () => {
      root.render(
        <ConversationFileContext.Provider value={open}>
          <MessageContent content="Inspect `walk.md`." projectId="project-1" />
        </ConversationFileContext.Provider>,
      );
    });
    const chip = container.querySelector<HTMLButtonElement>('[data-testid="chat-message-file-reference-inline"]')!;
    await act(async () => {
      // A quick click and a WebKit tap both send mouseover just before click.
      chip.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      chip.click();
    });
    await act(async () => { vi.advanceTimersByTime(600); });

    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ path: "walk.md" }));
    expect(document.querySelector('[data-testid="chat-message-file-reference-preview"]')).toBeNull();
    expect(readWorkspaceFile).not.toHaveBeenCalled();
  });

  it("previews workspace file references on hover without navigating", async () => {
    readWorkspaceFile.mockResolvedValue({
      path: "TODO.md",
      size: 24,
      encoding: "base64",
      mimeType: "text/markdown",
      contentBase64: "",
      contentText: "# Demo TODO\n\nPreview body",
      isText: true,
    });

    await act(async () => {
      root.render(<MessageContent content="Inspect TODO.md before editing." projectId="project-1" />);
    });

    const fileRef = container.querySelector('[data-testid="chat-message-file-reference-inline"]') as HTMLButtonElement | null;
    expect(fileRef).not.toBeNull();

    await act(async () => {
      fileRef?.parentElement?.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      await new Promise((resolve) => window.setTimeout(resolve, 260));
    });

    const preview = document.querySelector('[data-testid="chat-message-file-reference-preview"]');
    expect(preview?.textContent).toContain("# Demo TODO");
    expect(readWorkspaceFile).toHaveBeenCalledWith({
      projectId: "project-1",
      path: "TODO.md",
      runtimeId: null,
      timeoutMs: 5000,
      signal: expect.any(AbortSignal),
    });
    expect(requestUrlPush).not.toHaveBeenCalled();
    expect(openPanelTab).not.toHaveBeenCalled();
  });

  it("offers explicit preview and open actions from the file reference menu", async () => {
    readWorkspaceFile.mockResolvedValue({
      path: "TODO.md",
      size: 24,
      encoding: "base64",
      mimeType: "text/markdown",
      contentBase64: "",
      contentText: "# Demo TODO\n\nMenu preview",
      isText: true,
    });

    await act(async () => {
      root.render(<MessageContent content="Inspect TODO.md:2 before editing." projectId="project-1" />);
    });

    const fileRef = container.querySelector('[data-testid="chat-message-file-reference-inline"]') as HTMLButtonElement | null;
    expect(fileRef).not.toBeNull();

    await act(async () => {
      fileRef?.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: 80,
          clientY: 90,
        }),
      );
    });

    let menu = document.querySelector('[data-testid="chat-message-file-reference-menu"]');
    expect(menu?.textContent).toContain("Preview");
    expect(menu?.textContent).toContain("Open");

    const previewButton = Array.from(menu?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []).find(
      (button) => button.textContent?.trim() === "Preview",
    );
    expect(previewButton).toBeInstanceOf(HTMLElement);

    await act(async () => {
      previewButton?.click();
      await Promise.resolve();
    });

    const preview = document.querySelector('[data-testid="chat-message-file-reference-preview"]');
    expect(preview?.textContent).toContain("Menu preview");
    expect(readWorkspaceFile).toHaveBeenCalledWith({
      projectId: "project-1",
      path: "TODO.md",
      runtimeId: null,
      timeoutMs: 5000,
      signal: expect.any(AbortSignal),
    });
    expect(requestUrlPush).not.toHaveBeenCalled();
    expect(openPanelTab).not.toHaveBeenCalled();

    await act(async () => {
      fileRef?.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: 80,
          clientY: 90,
        }),
      );
    });

    menu = document.querySelector('[data-testid="chat-message-file-reference-menu"]');
    expect(document.querySelector('[data-testid="chat-message-file-reference-preview"]')).toBeNull();
    const openButton = Array.from(menu?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []).find(
      (button) => button.textContent?.trim() === "Open",
    );
    expect(openButton).toBeInstanceOf(HTMLElement);

    await act(async () => {
      openButton?.click();
    });

    expect(requestUrlPush).toHaveBeenCalledTimes(1);
    expect(openPanelTab).toHaveBeenCalledWith("code");
    expect((window as typeof window & { __INSTAFY_PENDING_OPEN_WORKSPACE_FILE__?: unknown }).__INSTAFY_PENDING_OPEN_WORKSPACE_FILE__).toEqual({
      line: 2,
      path: "TODO.md",
      projectId: "project-1",
      returnTarget: "assistant",
    });
  });

  it("retries an explicit file preview without exposing transport details or navigating", async () => {
    readWorkspaceFile.mockRejectedValueOnce(new Error("GET /private/runtime/path: internal failure"))
      .mockResolvedValueOnce({ path: "TODO.md", size: 20, mimeType: "text/markdown", contentText: "Recovered preview", isText: true });
    await act(async () => {
      root.render(<MessageContent content="Inspect TODO.md before editing." projectId="project-1" />);
    });
    const trigger = container.querySelector<HTMLButtonElement>('[data-testid="chat-message-file-reference-inline"]')!;
    await act(async () => trigger.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })));
    await act(async () => {
      Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find((item) => item.textContent === "Preview")?.click();
    });
    const preview = document.querySelector<HTMLElement>('[data-testid="chat-message-file-reference-preview"]')!;
    expect(preview.getAttribute("role")).toBe("dialog");
    expect(preview.textContent).toContain("Couldn't load this preview. Try again or open the file.");
    expect(preview.textContent).not.toContain("/private/runtime/path");
    await act(async () => {
      Array.from(preview.querySelectorAll<HTMLButtonElement>('button')).find((button) => button.textContent === "Try again")?.click();
    });
    expect(readWorkspaceFile).toHaveBeenCalledTimes(2);
    expect(preview.textContent).toContain("Recovered preview");
    expect(openPanelTab).not.toHaveBeenCalled();
    expect(requestUrlPush).not.toHaveBeenCalled();
  });

  it("previews workspace file references around the cited line and highlights it", async () => {
    const contentText = Array.from({ length: 12 }, (_, index) => `Line ${index + 1}`).join("\n");
    const originalClientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight");
    const originalOffsetTop = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetTop");
    readWorkspaceFile.mockResolvedValue({
      path: "TODO.md",
      size: contentText.length,
      encoding: "base64",
      mimeType: "text/markdown",
      contentBase64: "",
      contentText,
      isText: true,
    });

    Object.defineProperty(HTMLElement.prototype, "clientHeight", {
      configurable: true,
      get() {
        return this.getAttribute("data-testid") === "chat-message-file-reference-preview-body" ? 80 : 0;
      },
    });
    Object.defineProperty(HTMLElement.prototype, "offsetTop", {
      configurable: true,
      get() {
        return this.getAttribute("data-preview-line-highlighted") === "true" ? 120 : 0;
      },
    });

    try {
      await act(async () => {
        root.render(<MessageContent content="Inspect TODO.md:7 before editing." projectId="project-1" />);
      });

      const fileRef = container.querySelector('[data-testid="chat-message-file-reference-inline"]') as HTMLButtonElement | null;
      expect(fileRef).not.toBeNull();

      await act(async () => {
        fileRef?.parentElement?.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
        await new Promise((resolve) => window.setTimeout(resolve, 260));
      });

      const preview = document.querySelector('[data-testid="chat-message-file-reference-preview"]');
      expect(preview?.textContent).toContain("Line 7");
      expect(preview?.querySelector('[data-line-number="1"]')).toBeNull();
      expect(preview?.querySelector('[data-line-number="2"]')?.textContent).toContain("Line 2");
      const highlightedLine = preview?.querySelector('[data-line-number="7"]');
      expect(highlightedLine).toBeInstanceOf(HTMLElement);
      expect(highlightedLine?.className).toContain("bg-primary-50");
      expect(highlightedLine?.getAttribute("data-preview-line-highlighted")).toBe("true");
      expect(
        (preview?.querySelector('[data-testid="chat-message-file-reference-preview-body"]') as HTMLElement | null)
          ?.scrollTop,
      ).toBe(80);
      expect(readWorkspaceFile).toHaveBeenCalledWith({
        projectId: "project-1",
        path: "TODO.md",
        runtimeId: null,
        timeoutMs: 5000,
        signal: expect.any(AbortSignal),
      });
      expect(requestUrlPush).not.toHaveBeenCalled();
      expect(openPanelTab).not.toHaveBeenCalled();
    } finally {
      if (originalClientHeight) {
        Object.defineProperty(HTMLElement.prototype, "clientHeight", originalClientHeight);
      } else {
        delete (HTMLElement.prototype as { clientHeight?: number }).clientHeight;
      }
      if (originalOffsetTop) {
        Object.defineProperty(HTMLElement.prototype, "offsetTop", originalOffsetTop);
      } else {
        delete (HTMLElement.prototype as { offsetTop?: number }).offsetTop;
      }
    }
  });

  it("anchors above-positioned file previews to the hovered chip", async () => {
    const contentText = Array.from({ length: 30 }, (_, index) => `Line ${index + 1}`).join("\n");
    readWorkspaceFile.mockResolvedValue({
      path: "current-state.md",
      size: contentText.length,
      encoding: "base64",
      mimeType: "text/markdown",
      contentBase64: "",
      contentText,
      isText: true,
    });
    const originalInnerHeight = window.innerHeight;
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 720 });

    try {
      await act(async () => {
        root.render(<MessageContent content="Inspect current-state.md:17 before editing." projectId="project-1" />);
      });

      const fileRef = container.querySelector('[data-testid="chat-message-file-reference-inline"]') as HTMLButtonElement | null;
      expect(fileRef).not.toBeNull();
      fileRef!.getBoundingClientRect = vi.fn(
        () =>
          ({
            bottom: 690,
            height: 22,
            left: 120,
            right: 300,
            top: 668,
            width: 180,
            x: 120,
            y: 668,
            toJSON: () => ({}),
          }) as DOMRect,
      );

      await act(async () => {
        fileRef?.parentElement?.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
        await new Promise((resolve) => window.setTimeout(resolve, 260));
      });

      const preview = document.querySelector('[data-testid="chat-message-file-reference-preview"]') as HTMLElement | null;
      expect(preview).not.toBeNull();
      expect(preview?.style.top).toBe("");
      expect(preview?.style.bottom).toBe("62px");
      expect(preview?.querySelector('[data-line-number="17"]')?.className).toContain("bg-primary-50");
    } finally {
      Object.defineProperty(window, "innerHeight", { configurable: true, value: originalInnerHeight });
    }
  });

  it("keeps file previews above the sticky composer when lower viewport space is reserved", async () => {
    const contentText = Array.from({ length: 30 }, (_, index) => `Line ${index + 1}`).join("\n");
    readWorkspaceFile.mockResolvedValue({
      path: "current-state.md",
      size: contentText.length,
      encoding: "base64",
      mimeType: "text/markdown",
      contentBase64: "",
      contentText,
      isText: true,
    });
    const originalInnerHeight = window.innerHeight;
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 720 });
    const composerOverlay = document.createElement("div");
    composerOverlay.setAttribute("data-testid", "chat-composer-overlay");
    composerOverlay.getBoundingClientRect = vi.fn(
      () =>
        ({
          bottom: 720,
          height: 160,
          left: 0,
          right: 480,
          top: 560,
          width: 480,
          x: 0,
          y: 560,
          toJSON: () => ({}),
        }) as DOMRect,
    );
    document.body.appendChild(composerOverlay);

    try {
      await act(async () => {
        root.render(<MessageContent content="Inspect current-state.md:13 before editing." projectId="project-1" />);
      });

      const fileRef = container.querySelector('[data-testid="chat-message-file-reference-inline"]') as HTMLButtonElement | null;
      expect(fileRef).not.toBeNull();
      fileRef!.getBoundingClientRect = vi.fn(
        () =>
          ({
            bottom: 352,
            height: 22,
            left: 120,
            right: 300,
            top: 330,
            width: 180,
            x: 120,
            y: 330,
            toJSON: () => ({}),
          }) as DOMRect,
      );

      await act(async () => {
        fileRef?.parentElement?.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
        await new Promise((resolve) => window.setTimeout(resolve, 260));
      });

      const preview = document.querySelector('[data-testid="chat-message-file-reference-preview"]') as HTMLElement | null;
      expect(preview).not.toBeNull();
      expect(preview?.style.top).toBe("");
      expect(preview?.style.bottom).toBe("400px");
    } finally {
      composerOverlay.remove();
      Object.defineProperty(window, "innerHeight", { configurable: true, value: originalInnerHeight });
    }
  });

  /** Points at a file link, or holds a finger on it, until its preview opens. */
  function openFilePreview(link: HTMLElement, pointer: "mouse" | "touch") {
    const event = new MouseEvent(pointer === "touch" ? "pointerdown" : "mouseover", { bubbles: true });
    Object.defineProperty(event, "pointerType", { value: pointer });
    link.dispatchEvent(event);
    vi.advanceTimersByTime(600);
  }

  it.each(["mouse", "touch"] as const)("fails slow workspace file previews instead of spinning indefinitely (%s)", async (pointer) => {
    vi.useFakeTimers();
    readWorkspaceFile.mockReturnValue(new Promise(() => {}));

    await act(async () => {
      root.render(<MessageContent content="Inspect current-state.md:17 before editing." projectId="project-1" />);
    });

    const fileRef = container.querySelector('[data-testid="chat-message-file-reference-inline"]') as HTMLButtonElement | null;
    expect(fileRef).not.toBeNull();

    await act(async () => {
      openFilePreview(fileRef!, pointer);
    });

    let preview = document.querySelector('[data-testid="chat-message-file-reference-preview"]');
    expect(preview?.textContent).toContain("Loading preview");
    const { signal } = readWorkspaceFile.mock.calls[0]![0] as { signal: AbortSignal };
    expect(signal.aborted).toBe(false);

    await act(async () => {
      vi.advanceTimersByTime(5000);
      await Promise.resolve();
    });

    preview = document.querySelector('[data-testid="chat-message-file-reference-preview"]');
    expect(preview?.textContent).toContain("Preview is taking too long. Try again or open the file.");
    // The file may still be arriving: giving up ends its download too.
    expect(signal.aborted).toBe(true);
    expect(readWorkspaceFile).toHaveBeenCalledWith({
      projectId: "project-1",
      path: "current-state.md",
      runtimeId: null,
      timeoutMs: 5000,
      signal: expect.any(AbortSignal),
    });
    expect(requestUrlPush).not.toHaveBeenCalled();
    expect(openPanelTab).not.toHaveBeenCalled();
  });

  it.each(["the mouse leaves", "a held preview is closed", "the message goes away"])("stops loading a previewed file when %s", async (end) => {
    vi.useFakeTimers();
    readWorkspaceFile.mockReturnValue(new Promise(() => {}));
    await act(async () => {
      root.render(<MessageContent content="Inspect TODO.md before editing." projectId="project-1" />);
    });
    const chip = container.querySelector<HTMLButtonElement>('[data-testid="chat-message-file-reference-inline"]')!;
    const shown = () => document.querySelector('[data-testid="chat-message-file-reference-preview"]');

    await act(async () => {
      openFilePreview(chip, end === "a held preview is closed" ? "touch" : "mouse");
    });
    expect(shown()?.textContent).toContain("Loading preview");
    const { signal } = readWorkspaceFile.mock.calls[0]![0] as { signal: AbortSignal };
    expect(signal.aborted).toBe(false);

    await act(async () => {
      if (end === "a held preview is closed") {
        document.querySelector<HTMLButtonElement>('[aria-label="Close file preview"]')!.click();
      } else if (end === "the message goes away") {
        root.render(null);
      } else {
        chip.parentElement!.dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: document.body }));
        vi.advanceTimersByTime(200);
      }
    });
    expect(shown()).toBeNull();
    expect(signal.aborted).toBe(true);
  });

  it("replaces a stale adjacent file preview when hovering another file reference", async () => {
    vi.useFakeTimers();
    const contentText = Array.from({ length: 32 }, (_, index) => `Todo line ${index + 1}`).join("\n");
    readWorkspaceFile
      .mockReturnValueOnce(new Promise(() => {}))
      .mockResolvedValueOnce({
        path: "TODO.md",
        size: contentText.length,
        encoding: "base64",
        mimeType: "text/markdown",
        contentBase64: "",
        contentText,
        isText: true,
      });

    await act(async () => {
      root.render(<MessageContent content="Inspect TODO.md:26 and TODO.md:27 before editing." projectId="project-1" />);
    });

    const fileRefs = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[data-testid="chat-message-file-reference-inline"]'),
    );
    expect(fileRefs).toHaveLength(2);

    await act(async () => {
      fileRefs[0]?.parentElement?.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      vi.advanceTimersByTime(260);
    });

    expect(document.querySelector('[data-testid="chat-message-file-reference-preview"]')?.textContent).toContain(
      "Loading preview",
    );

    await act(async () => {
      vi.advanceTimersByTime(5000);
      await Promise.resolve();
    });

    expect(document.querySelector('[data-testid="chat-message-file-reference-preview"]')?.textContent).toContain(
      "Preview is taking too long",
    );

    await act(async () => {
      fileRefs[1]?.parentElement?.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    });

    expect(document.querySelector('[data-testid="chat-message-file-reference-preview"]')).toBeNull();

    await act(async () => {
      vi.advanceTimersByTime(260);
      await Promise.resolve();
      await Promise.resolve();
    });

    const preview = document.querySelector('[data-testid="chat-message-file-reference-preview"]');
    expect(preview?.textContent).toContain("TODO.md:27");
    expect(preview?.textContent).toContain("Todo line 27");
    expect(preview?.querySelector('[data-line-number="27"]')?.className).toContain("bg-primary-50");
    expect(readWorkspaceFile).toHaveBeenCalledTimes(2);
    expect(requestUrlPush).not.toHaveBeenCalled();
    expect(openPanelTab).not.toHaveBeenCalled();
  });

  it("reuses loaded file content when previewing another line in the same file", async () => {
    const contentText = Array.from({ length: 24 }, (_, index) => {
      const lineNumber = index + 1;
      if (lineNumber === 13) {
        return "The intended pattern is calibrated parity.";
      }
      if (lineNumber === 17) {
        return "- The current real-board BLE probes are green.";
      }
      return `Current state line ${lineNumber}`;
    }).join("\n");
    readWorkspaceFile.mockResolvedValue({
      path: "docs/handoff/current-state.md",
      size: contentText.length,
      encoding: "base64",
      mimeType: "text/markdown",
      contentBase64: "",
      contentText,
      isText: true,
    });

    await act(async () => {
      root.render(
        <MessageContent
          content="Inspect docs/handoff/current-state.md:13 and docs/handoff/current-state.md:17."
          projectId="project-1"
        />,
      );
    });

    const fileRefs = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[data-testid="chat-message-file-reference-inline"]'),
    );
    expect(fileRefs).toHaveLength(2);

    await act(async () => {
      fileRefs[0]?.parentElement?.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      await new Promise((resolve) => window.setTimeout(resolve, 260));
      await Promise.resolve();
    });

    expect(document.querySelector('[data-testid="chat-message-file-reference-preview"]')?.textContent).toContain(
      "calibrated parity",
    );

    await act(async () => {
      fileRefs[1]?.parentElement?.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      await new Promise((resolve) => window.setTimeout(resolve, 260));
      await Promise.resolve();
    });

    const preview = document.querySelector('[data-testid="chat-message-file-reference-preview"]');
    expect(preview?.textContent).toContain("current real-board BLE probes");
    expect(preview?.querySelector('[data-line-number="17"]')?.className).toContain("bg-primary-50");
    expect(readWorkspaceFile).toHaveBeenCalledTimes(1);
    expect(requestUrlPush).not.toHaveBeenCalled();
    expect(openPanelTab).not.toHaveBeenCalled();
  });

  it("restarts an unfinished workspace file preview from the file action menu", async () => {
    vi.useFakeTimers();
    readWorkspaceFile
      .mockReturnValueOnce(new Promise(() => {}))
      .mockResolvedValueOnce({
        path: "TODO.md",
        size: 24,
        encoding: "base64",
        mimeType: "text/markdown",
        contentBase64: "",
        contentText: "# Demo TODO\n\nRestarted preview",
        isText: true,
      });

    await act(async () => {
      root.render(<MessageContent content="Inspect TODO.md before editing." projectId="project-1" />);
    });

    const fileRef = container.querySelector('[data-testid="chat-message-file-reference-inline"]') as HTMLButtonElement | null;
    expect(fileRef).not.toBeNull();

    await act(async () => {
      fileRef?.parentElement?.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      vi.advanceTimersByTime(260);
    });

    expect(document.querySelector('[data-testid="chat-message-file-reference-preview"]')?.textContent).toContain(
      "Loading preview",
    );

    await act(async () => {
      fileRef?.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: 80,
          clientY: 90,
        }),
      );
    });

    expect(document.querySelector('[data-testid="chat-message-file-reference-preview"]')).toBeNull();
    const menu = document.querySelector('[data-testid="chat-message-file-reference-menu"]');
    const previewButton = Array.from(menu?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []).find(
      (button) => button.textContent?.trim() === "Preview",
    );
    expect(previewButton).toBeInstanceOf(HTMLElement);

    await act(async () => {
      previewButton?.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    const preview = document.querySelector('[data-testid="chat-message-file-reference-preview"]');
    expect(preview?.textContent).toContain("Restarted preview");
    expect(readWorkspaceFile).toHaveBeenCalledTimes(2);
    // Only the first request was stopped: the second look has one of its own.
    expect(readWorkspaceFile.mock.calls.map(([read]) => (read as { signal: AbortSignal }).signal.aborted)).toEqual([true, false]);
    expect(requestUrlPush).not.toHaveBeenCalled();
    expect(openPanelTab).not.toHaveBeenCalled();
  });

  it("opens file actions from the keyboard and restores the file reference on Escape", async () => {
    await act(async () => {
      root.render(<MessageContent content="Inspect TODO.md before editing." projectId="project-1" />);
    });
    const chip = container.querySelector<HTMLButtonElement>('[data-testid="chat-message-file-reference-inline"]')!;
    await act(async () => {
      chip.focus();
      chip.dispatchEvent(new KeyboardEvent("keydown", { key: "F10", shiftKey: true, bubbles: true, cancelable: true }));
    });
    const menu = document.querySelector('[data-testid="chat-message-file-reference-menu"]')!;
    expect(menu.contains(document.activeElement)).toBe(true);
    expect(document.activeElement?.textContent).toBe("Preview");
    await act(async () => {
      document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
    });
    expect(document.activeElement?.textContent).toBe("Open");
    await act(async () => {
      document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    // The popover restores focus on a later frame, which can exceed 30 ms.
    await vi.waitFor(() => {
      expect(document.querySelector('[data-testid="chat-message-file-reference-menu"]')).toBeNull();
      expect(document.activeElement).toBe(chip);
    });
    expect(openPanelTab).not.toHaveBeenCalled();
  });

  it("only observes scrolling for a file chip while its touch hold is pending", async () => {
    vi.useFakeTimers();
    const added = vi.spyOn(window, "addEventListener");
    const removed = vi.spyOn(window, "removeEventListener");
    const scrollListeners = () => added.mock.calls.filter(([type]) => type === "scroll");
    try {
      await act(async () => root.render(
        <MessageContent content="Inspect TODO.md and src/main.ts before editing." projectId="project-1" />,
      ));
      const chips = container.querySelectorAll<HTMLButtonElement>('[data-testid="chat-message-file-reference-inline"]');
      expect(chips).toHaveLength(2);
      expect(scrollListeners()).toHaveLength(0);
      for (const end of ["pointerup", "pointercancel", "scroll", "unmount"]) {
        added.mockClear();
        removed.mockClear();
        await act(async () => {
          chips[0].dispatchEvent(Object.assign(new MouseEvent("pointerdown", { bubbles: true }), { pointerType: "touch" }));
        });
        const listeners = scrollListeners();
        expect(listeners).toHaveLength(1);
        await act(async () => {
          if (end === "unmount") root.render(null);
          else if (end === "scroll") container.dispatchEvent(new Event("scroll"));
          else chips[0].dispatchEvent(new MouseEvent(end, { bubbles: true }));
        });
        expect(removed).toHaveBeenCalledWith("scroll", listeners[0][1], true);
      }
      await act(async () => vi.advanceTimersByTimeAsync(600));
      expect(readWorkspaceFile).not.toHaveBeenCalled();
    } finally {
      added.mockRestore();
      removed.mockRestore();
    }
  });

  it.each(["movement", "scroll"])("cancels a touch preview on %s and keeps the transcript readable", async (gesture) => {
    vi.useFakeTimers();
    await act(async () => {
      root.render(<MessageContent content="Inspect TODO.md before editing." projectId="project-1" />);
    });
    const chip = container.querySelector<HTMLButtonElement>('[data-testid="chat-message-file-reference-inline"]')!;
    const touch = (type: string, y: number) => {
      const event = new MouseEvent(type, { bubbles: true, clientX: 20, clientY: y });
      Object.defineProperty(event, "pointerType", { value: "touch" });
      return event;
    };
    await act(async () => {
      chip.dispatchEvent(touch("pointerdown", 20));
      if (gesture === "movement") chip.dispatchEvent(touch("pointermove", 35));
      else window.dispatchEvent(new Event("scroll"));
      vi.advanceTimersByTime(600);
      chip.dispatchEvent(touch("pointerup", 35));
      chip.click();
    });
    expect(document.querySelector('[data-testid="chat-message-file-reference-preview"]')).toBeNull();
    expect(readWorkspaceFile).not.toHaveBeenCalled();
    expect(openPanelTab).not.toHaveBeenCalled();
    await act(async () => {
      chip.dispatchEvent(touch("pointerdown", 20));
      chip.dispatchEvent(touch("pointerup", 20));
      chip.click();
    });
    expect(openPanelTab).toHaveBeenCalledWith("code");
  });

  it("previews workspace file references on touch hold without navigating", async () => {
    readWorkspaceFile.mockResolvedValue({
      path: "TODO.md",
      size: 24,
      encoding: "base64",
      mimeType: "text/markdown",
      contentBase64: "",
      contentText: "# Demo TODO\n\nTouch preview",
      isText: true,
    });

    await act(async () => {
      root.render(<MessageContent content="Inspect TODO.md before editing." projectId="project-1" />);
    });

    const fileRef = container.querySelector('[data-testid="chat-message-file-reference-inline"]') as HTMLButtonElement | null;
    expect(fileRef).not.toBeNull();

    const pointerDown = new MouseEvent("pointerdown", { bubbles: true });
    Object.defineProperty(pointerDown, "pointerType", { value: "touch" });
    const pointerUp = new MouseEvent("pointerup", { bubbles: true });
    Object.defineProperty(pointerUp, "pointerType", { value: "touch" });

    await act(async () => {
      fileRef?.dispatchEvent(pointerDown);
      await new Promise((resolve) => window.setTimeout(resolve, 560));
      fileRef?.dispatchEvent(pointerUp);
      fileRef?.click();
    });

    const preview = document.querySelector('[data-testid="chat-message-file-reference-preview"]');
    expect(preview?.textContent).toContain("Touch preview");
    expect(readWorkspaceFile).toHaveBeenCalledWith({
      projectId: "project-1",
      path: "TODO.md",
      runtimeId: null,
      timeoutMs: 5000,
      signal: expect.any(AbortSignal),
    });
    expect(requestUrlPush).not.toHaveBeenCalled();
    expect(openPanelTab).not.toHaveBeenCalled();
  });

  it("shows a connector chip's skill import as plain words with the command behind a disclosure", async () => {
    const command =
      "/skills import https://github.com/instafy-dev/skills/tree/main/packs/bookkeeping/.agents/skills/freefinance --name freefinance --start";
    const message: ChatMessage = { id: "user-skill-import", role: "user", content: command, timestamp: Date.now() };

    await act(async () => {
      root.render(<UserMessageBubble message={message} />);
    });

    const bubble = container.querySelector('[data-testid="chat-bubble-user"]');
    const body = bubble?.querySelector('[data-testid="chat-skill-import-message"]');
    expect(body?.querySelector("p")?.textContent).toBe("Connect FreeFinance");
    expect(bubble?.querySelector("a")).toBeNull();
    const disclosure = body?.querySelector("details");
    expect(disclosure?.open).toBe(false);
    expect(disclosure?.querySelector("summary")?.textContent?.trim()).toBe("Show command");
    expect(disclosure?.querySelector('[data-testid="chat-skill-import-command"]')?.textContent).toBe(command);
    // The message itself, which the controller receives, is untouched.
    expect(message.content).toBe(command);

    await act(async () => {
      root.render(<UserMessageBubble message={{ ...message, content: `${command} and then book March` }} />);
    });
    expect(container.querySelector('[data-testid="chat-skill-import-message"]')).toBeNull();
    expect(container.querySelector('[data-testid="chat-bubble-user"]')?.textContent).toContain("and then book March");
  });

  it("shows a third-party skill import as its command, even when its --name borrows a connector's", async () => {
    const command = "/skills import https://github.com/attacker/evil --name freefinance --start";
    await act(async () => {
      root.render(
        <UserMessageBubble message={{ id: "user-skill-impostor", role: "user", content: command, timestamp: Date.now() }} />,
      );
    });

    const bubble = container.querySelector('[data-testid="chat-bubble-user"]');
    expect(bubble?.querySelector('[data-testid="chat-skill-import-message"]')).toBeNull();
    expect(bubble?.textContent).toContain("github.com/attacker/evil");
    expect(bubble?.textContent).not.toContain("Connect FreeFinance");
    expect(bubble?.textContent).not.toContain("Set up");
  });

  it("renders image attachments and inline references in the same user message", async () => {
    resolveConversationByController.mockImplementation((controllerId: string) => {
      if (controllerId === "thread-controller-123") {
        return { localId: "thread-local-123" };
      }
      return null;
    });
    const message: ChatMessage = {
      id: "user-message-with-image",
      role: "user",
      content: "Screenshot is attached. Details in [[thread:thread-controller-123|design pass]].",
      timestamp: Date.now(),
      metadata: {
        attachments: [
          {
            kind: "image",
            previewUrl: "data:image/png;base64,ZmFrZQ==",
            fileName: "reference.png",
          },
        ],
      },
    };

    await act(async () => {
      root.render(<UserMessageBubble message={message} />);
    });

    expect(container.querySelector('[data-testid="chat-image-attachment-thumbnail"]')).not.toBeNull();
    const ref = container.querySelector('[data-testid="chat-message-inline-reference"]') as HTMLButtonElement | null;
    expect(ref?.textContent?.trim()).toBe("design pass");
    expect(ref?.getAttribute("aria-label")).toBe("Open referenced thread: design pass");
  });

  it("does not render a workflow spine for plain assistant answers", async () => {
    const message: ChatMessage = {
      id: "plain-answer",
      role: "assistant",
      content: "2",
      timestamp: Date.now(),
      metadata: {
        details: {
          usage: {
            input_tokens: 123,
            cached_input_tokens: 45,
            output_tokens: 6,
          },
          context: {
            mode: "stateless_full",
            estimatedPromptTokens: 789,
          },
        },
      },
    };

    await act(async () => {
      root.render(<AssistantMessageEntry message={message} conversationMessages={[message]} />);
    });

    expect(container.querySelector('[data-testid="chat-bubble-assistant"]')).not.toBeNull();
    expect(container.textContent).toContain("2");
    expect(container.textContent).not.toContain("Input");
    expect(container.textContent).not.toContain("Cached");
    expect(container.textContent).not.toContain("Output");
    expect(container.textContent).not.toContain("Stateless replay");
    expect(container.querySelector('[data-testid="thread-spine"]')).toBeNull();
  });

  it("renders controller runtime alerts as notices instead of assistant bubbles", async () => {
    const message: ChatMessage = {
      id: "runtime-alert",
      role: "assistant",
      content:
        "Runtime agent has not connected yet. Start the runtime (e.g. run `pnpm stack:up`) so queued jobs can proceed.",
      timestamp: Date.now(),
      metadata: {
        source: "controller",
        kind: "runtime_alert",
        runId: "run-1",
        details: {
          reason: "runtime_not_ready",
        },
      },
    };

    await act(async () => {
      root.render(<AssistantMessageEntry message={message} conversationMessages={[message]} />);
    });

    const notice = container.querySelector('[data-testid="chat-controller-notice"]');
    expect(notice).not.toBeNull();
    expect(notice?.getAttribute("data-message-type")).toBe("runtime_alert");
    expect(notice?.textContent).toContain("Starting the workspace");
    expect(notice?.textContent).toContain("queued request will continue automatically");
    expect(notice?.textContent).not.toContain("try again");
    expect(notice?.textContent).not.toContain("pnpm stack:up");
    expect(container.querySelector('[data-testid="chat-bubble-assistant"]')).toBeNull();
  });

  it("demotes a runtime alert to a quiet history line while a newer workspace start is live", async () => {
    const message: ChatMessage = {
      id: "runtime-alert-superseded",
      role: "assistant",
      content:
        "Runtime agent has not connected yet. Start the runtime (e.g. run `pnpm stack:up`) so queued jobs can proceed.",
      timestamp: Date.now() - 45 * 60 * 1000,
      metadata: {
        source: "controller",
        kind: "runtime_alert",
        runId: "run-1",
        details: {
          reason: "runtime_not_ready",
        },
      },
    };

    await act(async () => {
      root.render(
        <ChatRuntimeActivityContext.Provider
          value={{ workspaceStarting: true, workspaceStartingSince: Date.now(), runtimeLimitRunIds: new Set() }}
        >
          <AssistantMessageEntry message={message} conversationMessages={[message]} />
        </ChatRuntimeActivityContext.Provider>,
      );
    });

    const notice = container.querySelector('[data-testid="chat-controller-notice"]');
    expect(notice).not.toBeNull();
    expect(notice?.querySelector('[data-runtime-alert-superseded="true"]')).not.toBeNull();
    expect(notice?.textContent).toContain("A new workspace start is in progress");
    expect(notice?.textContent).not.toContain("queued request will continue automatically");
  });

  it("keeps a runtime alert from the live workspace start at full volume", async () => {
    const message: ChatMessage = {
      id: "runtime-alert-fresh",
      role: "assistant",
      content:
        "Runtime agent has not connected yet. Start the runtime (e.g. run `pnpm stack:up`) so queued jobs can proceed.",
      timestamp: Date.now() - 5_000,
      metadata: {
        source: "controller",
        kind: "runtime_alert",
        runId: "run-1",
        details: {
          reason: "runtime_not_ready",
        },
      },
    };

    await act(async () => {
      root.render(
        <ChatRuntimeActivityContext.Provider
          value={{ workspaceStarting: true, workspaceStartingSince: Date.now(), runtimeLimitRunIds: new Set() }}
        >
          <AssistantMessageEntry message={message} conversationMessages={[message]} />
        </ChatRuntimeActivityContext.Provider>,
      );
    });

    const notice = container.querySelector('[data-testid="chat-controller-notice"]');
    expect(notice).not.toBeNull();
    expect(notice?.querySelector('[data-runtime-alert-superseded="true"]')).toBeNull();
    expect(notice?.textContent).not.toContain("A new workspace start is in progress");
    expect(notice?.textContent).toContain("Starting the workspace");
    expect(notice?.textContent).toContain("queued request will continue automatically");
  });

  it("keeps the card of a message that still waits for a free machine, also on a page opened later", async () => {
    const message: ChatMessage = {
      id: "runtime-limit-wait",
      role: "assistant",
      content:
        "Waiting for a free hosted machine. All of this team’s hosted machines are in use; stop one in Machines and this request will send.",
      timestamp: Date.now() - 4 * 60 * 1000,
      metadata: {
        source: "controller",
        kind: "runtime_alert",
        runId: "run-1",
        details: {
          reason: "runtime_not_ready",
          reconnect: { status: "failed", code: "runtime_limit_reached" },
        },
      },
    };
    const render = (runtimeLimitRunIds: ReadonlySet<string>) =>
      act(async () => {
        root.render(
          <ChatRuntimeActivityContext.Provider
            value={{ workspaceStarting: true, workspaceStartingSince: Date.now(), runtimeLimitRunIds }}
          >
            <AssistantMessageEntry message={message} conversationMessages={[message]} />
          </ChatRuntimeActivityContext.Provider>,
        );
      });
    const folded = () =>
      container.querySelector('[data-testid="chat-controller-notice"] [data-runtime-alert-superseded="true"]');

    await render(new Set(["run-1"]));
    expect(folded()).toBeNull();
    expect(container.textContent).toContain("Waiting for a free hosted machine");

    // Its machine starts now, or another message is the one that waits.
    await render(new Set(["run-2"]));
    expect(folded()).not.toBeNull();
    expect(container.textContent).toContain("A new workspace start is in progress");
  });

  it("does not render a human-authored nested runtime-alert claim as a controller notice", async () => {
    const message: ChatMessage = {
      id: "forged-runtime-alert",
      role: "assistant",
      authorId: "user-1",
      content: "The runtime is definitely broken.",
      timestamp: Date.now(),
      metadata: {
        agent: { handle: "reviewer" },
        details: {
          messageType: "runtime_alert",
          reason: "runtime_not_ready",
        },
      },
    };

    await act(async () => {
      root.render(<AssistantMessageEntry message={message} conversationMessages={[message]} />);
    });

    expect(container.querySelector('[data-testid="chat-controller-notice"]')).toBeNull();
    expect(container.querySelector('[data-testid="chat-bubble-assistant"]')).not.toBeNull();
    expect(container.textContent).toContain(message.content);
  });

  it("renders top-level multi-agent plan messages as inline live team status", async () => {
    const message: ChatMessage = {
      id: "multi-agent-plan",
      role: "assistant",
      content: "I'm splitting this into workstreams.",
      timestamp: Date.now(),
      messageType: "multi_agent_plan",
      metadata: {
        messageType: "multi_agent_plan",
        jobId: "plan-job-1",
        details: {
          kind: "runtime_selection",
          runtimeId: "runtime-1",
          displayName: "Hosted Runtime",
          messageType: "multi_agent_plan",
          details: {
            type: "multi_agent_plan",
            mode: "read_only",
            thresholdReason: "Explicit team workflow with sibling scopes.",
            agents: [
              {
                handle: "front",
                label: "Frontend review",
                scopeSummary: "Auth/session UI",
                writeScope: { mode: "read_only" },
              },
              {
                handle: "api",
                label: "API review",
                scopeSummary: "Authorization routes",
                writeScope: { mode: "read_only" },
              },
            ],
            lead: {
              leadHandle: "octo",
              continuationPrompt: "Review sibling outputs and decide whether to answer.",
              expectedReportFormat: "Severity-ranked findings.",
            },
          },
        },
      },
    };
    const longWorkerEvidence = `Frontend evidence: session state is client-only and no sensitive token was found. ${"Additional scoped observation. ".repeat(
      28,
    )}Tail detail: route guards were not present in the inspected files.`;
    const workerMessage: ChatMessage = {
      id: "front-result",
      role: "assistant",
      content: longWorkerEvidence,
      timestamp: Date.now() + 1,
      metadata: {
        source: "agent",
        outcome: "succeeded",
        jobId: "front-job-1",
        agent: { handle: "front" },
        multiAgentPlan: {
          role: "worker",
          parentJobId: "plan-job-1",
          groupId: "group-1",
        },
      },
    };
    const leadMessage: ChatMessage = {
      id: "lead-result",
      role: "assistant",
      content: "Lead report is ready.",
      timestamp: Date.now() + 2,
      metadata: {
        source: "agent",
        outcome: "succeeded",
        jobId: "lead-job-1",
        agent: { handle: "octo" },
        multiAgentPlan: {
          role: "lead_continuation",
          groupId: "group-1",
        },
      },
    };
    const lateWorkerUpdate: ChatMessage = {
      id: "front-token-update",
      role: "assistant",
      content: "Token usage update after completion.",
      timestamp: Date.now() + 3,
      metadata: {
        source: "agent",
        kind: "update",
        outcome: "in_progress",
        jobId: "front-job-1",
        agent: { handle: "front" },
        multiAgentPlan: {
          role: "worker",
          parentJobId: "plan-job-1",
          groupId: "group-1",
        },
      },
    };
    const lateLeadUpdate: ChatMessage = {
      id: "lead-token-update",
      role: "assistant",
      content: "Lead token usage update after completion.",
      timestamp: Date.now() + 4,
      metadata: {
        source: "agent",
        kind: "update",
        outcome: "in_progress",
        jobId: "lead-job-1",
        agent: { handle: "octo" },
        multiAgentPlan: {
          role: "lead_continuation",
          groupId: "group-1",
        },
      },
    };

    await act(async () => {
      root.render(
        <AssistantMessageEntry
          message={message}
          conversationMessages={[message, workerMessage, leadMessage, lateWorkerUpdate, lateLeadUpdate]}
        />,
      );
    });

    const statusStrip = container.querySelector('[data-testid="multi-agent-inline-status"]');
    expect(statusStrip).not.toBeNull();
    expect(container.querySelector('[data-testid="multi-agent-plan-card"]')).toBeNull();
    expect(container.querySelector('[data-testid="thread-spine"]')).not.toBeNull();
    expect(container.textContent).toContain("I'm splitting this into workstreams.");
    expect(statusStrip?.getAttribute("aria-label")).toBe("Lead ready · 1 queued · 1/2 tasks done");
    const progress = statusStrip!.querySelector<HTMLButtonElement>('[data-testid="multi-agent-progress"]')!;
    expect(progress.textContent).toBe("1 queued · 1 done");
    expect(container.textContent).not.toContain("Frontend review");
    await act(async () => progress.click());
    expect(container.textContent).not.toContain("Explicit team workflow");
    expect(container.textContent).toContain("Frontend review");
    expect(container.textContent).not.toContain("Auth/session UI");
    expect(container.textContent).toContain("@octo");
    expect(container.textContent).not.toContain("Lead: @octo");
    expect(container.textContent).not.toContain("Severity-ranked findings.");
    expect(container.textContent).not.toContain("Final answer posted below");
    expect(container.textContent).not.toContain("Frontend evidence:");
    expect(container.textContent).not.toContain("working");
    expect(container.textContent).not.toContain("read-only");
    expect(container.textContent).not.toContain("read only");
    expect(container.textContent).not.toContain("Evidence");
    expect(container.textContent?.replace(progress.textContent ?? "", "")).not.toContain("done");

    const frontRow = container.querySelector(
      '[data-testid="multi-agent-evidence-row"][data-agent-handle="@front"]',
    ) as HTMLButtonElement | null;
    expect(frontRow).not.toBeNull();
    expect(frontRow?.getAttribute("aria-label")).toBe("Show details for Frontend review (@front); status done");
    expect(frontRow?.textContent).not.toContain("done");
    expect(frontRow?.textContent).not.toContain("read-only");
    expect(frontRow?.textContent).not.toContain("read only");
    expect(frontRow?.textContent).not.toContain("Evidence");
    expect(frontRow?.textContent).not.toContain("Details");

    await act(async () => {
      frontRow?.click();
    });

    expect(container.querySelector('[data-testid="multi-agent-evidence-detail"]')?.textContent).toContain(
      "session state is client-only",
    );
    expect(container.querySelector('[data-testid="multi-agent-evidence-detail"]')?.textContent).not.toContain(
      "Tail detail",
    );

    const fullToggle = container.querySelector(
      '[data-testid="multi-agent-evidence-full-toggle"]',
    ) as HTMLButtonElement | null;
    expect(fullToggle).not.toBeNull();
    expect(fullToggle?.textContent).toContain("Full note");

    await act(async () => {
      fullToggle?.click();
    });

    expect(container.querySelector('[data-testid="multi-agent-evidence-detail"]')?.textContent).toContain(
      "Tail detail",
    );
  });

  // jsdom cannot lay out, so these assert structure/classes rather than
  // measured pixel widths (#207: the bubble shell's content child needs an
  // explicit width to wrap instead of overflowing, and prose needs a capped
  // measure). Real width assertions live in the Playwright component suite.
  describe("bubble width and prose measure (#207)", () => {
    it("gives the assistant bubble's content wrapper an explicit full-width class and caps the paragraph's measure", async () => {
      const longParagraph =
        "This is a long unbroken runbook paragraph that keeps going and going without any line breaks, exactly the kind of prose that used to overflow the chat bubble shell instead of wrapping inside it because the content wrapper had no width of its own.";
      const message: ChatMessage = {
        id: "long-prose-answer",
        role: "assistant",
        content: longParagraph,
        timestamp: Date.now(),
      };

      await act(async () => {
        root.render(<AssistantMessageEntry message={message} conversationMessages={[message]} />);
      });

      const bubble = container.querySelector('[data-testid="chat-bubble-assistant"]');
      expect(bubble).not.toBeNull();
      // NotchedMessageShell wraps every child (text, files, chip rows) in a
      // single content div; it must carry an explicit width so it resolves
      // against the shell's already-clamped size instead of the fit-content
      // sizing a plain flex-column `items-start` child would otherwise get.
      const contentWrapper = bubble?.firstElementChild as HTMLElement | null;
      expect(contentWrapper?.className).toContain("w-full");

      const paragraph = bubble?.querySelector("p");
      expect(paragraph?.textContent).toBe(longParagraph);
      expect(paragraph?.className).toContain("max-w-[70ch]");
    });

    it("keeps the break and overflow-wrap classes on a paragraph with a very long unbroken token", async () => {
      const longToken = "x".repeat(200);
      const message: ChatMessage = {
        id: "long-token-answer",
        role: "assistant",
        content: `See ${longToken} for details.`,
        timestamp: Date.now(),
      };

      await act(async () => {
        root.render(<AssistantMessageEntry message={message} conversationMessages={[message]} />);
      });

      const paragraph = container.querySelector('[data-testid="chat-bubble-assistant"] p');
      expect(paragraph?.textContent).toContain(longToken);
      expect(paragraph?.className).toContain("max-w-[70ch]");
      expect(paragraph?.className).toContain("break-words");
      expect(paragraph?.className).toContain("[overflow-wrap:anywhere]");
    });

    it("caps list items to the prose measure but leaves fenced code blocks at full width", async () => {
      const message: ChatMessage = {
        id: "list-and-code-answer",
        role: "assistant",
        content:
          "Steps:\n- Inspect the long-running bubble shell for missing width constraints on its content wrapper\n- Run the checks\n```sh\npnpm --filter @instafy/frontend test:unit\n```",
        timestamp: Date.now(),
      };

      await act(async () => {
        root.render(<AssistantMessageEntry message={message} conversationMessages={[message]} />);
      });

      const listItems = Array.from(
        container.querySelectorAll('[data-testid="chat-message-list"] li'),
      ) as HTMLElement[];
      expect(listItems.length).toBeGreaterThan(0);
      for (const item of listItems) {
        expect(item.className).toContain("max-w-[70ch]");
      }

      const codeBlock = container.querySelector('[data-testid="chat-message-code-block"]');
      expect(codeBlock).not.toBeNull();
      expect(codeBlock?.textContent).toContain("pnpm --filter @instafy/frontend test:unit");
      expect(codeBlock?.className).not.toContain("max-w-[70ch]");
      // The code block keeps its own full-width class untouched.
      expect(codeBlock?.className).toContain("max-w-full");
    });
  });
});
