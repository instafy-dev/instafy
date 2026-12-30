import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// The em-dash gate for the first-run surfaces (the getting-started card, the
// credential gate bubble, the composer's Connect rows and the copy they draw
// on): no U+2014 anywhere in these files, comments included, and no "please"
// in their user-facing strings. Extend the list with every file the first-run
// journey touches.

const here = dirname(fileURLToPath(import.meta.url));
const components = resolve(here, "..");
const frontend = resolve(components, "../../../..");
const repo = resolve(frontend, "../..");

const GATED_FILES = [
  resolve(components, "AiCredentialsStatusBubble.tsx"),
  resolve(components, "ChatCredentialRequestEntries.tsx"),
  resolve(components, "ChatGettingStartedCard.tsx"),
  resolve(components, "device-auth/ConnectorOAuth.tsx"),
  resolve(components, "ConnectSheet.tsx"),
  resolve(components, "InlineSecretsForm.tsx"),
  resolve(components, "secretGrants.ts"),
  resolve(components, "useInstalledSkillNames.ts"),
  resolve(components, "ChatPanel.tsx"),
  resolve(components, "ChatSystemRows.tsx"),
  resolve(components, "ComposerActionMenu.tsx"),
  resolve(components, "ConnectChipStrip.tsx"),
  resolve(components, "connectors.ts"),
  resolve(components, "gettingStartedAiChoices.ts"),
  resolve(components, "mentionableMembers.ts"),
  resolve(components, "packCardText.ts"),
  resolve(frontend, "src/plugins/pluginList.json"),
  // The walkthrough now lives in the chat beside the card, so the renderer and
  // its link gate carry first-run copy too. These hold no pack text at
  // runtime, so the gate covers their own literals only: a sentence a pack
  // wrote and the model relayed still arrives ungated, which is why the link
  // gate writes out an unapproved host rather than trusting its label.
  resolve(components, "ChatMessageContent.tsx"),
  resolve(components, "chatMessageDialect.ts"),
  resolve(frontend, "src/components/chatLinkHosts.ts"),
  resolve(components, "useChatGettingStartedState.ts"),
  resolve(components, "chat-input/ChatInput.tsx"),
  resolve(components, "__tests__/AiCredentialsStatusBubble.test.tsx"),
  resolve(components, "__tests__/ChatGettingStartedCard.test.tsx"),
  resolve(components, "__tests__/ComposerActionMenu.test.tsx"),
  resolve(components, "__tests__/ConnectChipStrip.test.tsx"),
  resolve(components, "__tests__/ConnectSheet.test.tsx"),
  resolve(components, "__tests__/SecretRequestEntry.test.tsx"),
  resolve(components, "__tests__/connectors.test.ts"),
  resolve(components, "__tests__/gettingStartedAiChoices.test.ts"),
  resolve(components, "__tests__/mentionableMembers.test.ts"),
  resolve(components, "__tests__/packCardText.test.ts"),
  resolve(frontend, "src/components/__tests__/chatLinkHosts.test.ts"),
  resolve(components, "__tests__/useChatGettingStartedState.test.tsx"),
  resolve(frontend, "tests/playwright/component/chat-getting-started-card.spec.ts"),
  resolve(frontend, "tests/playwright/smoke/chat-onboarding.spec.ts"),
  resolve(frontend, "tests/playwright/smoke/skills-import.spec.ts"),
  // Sign-in is the step before first run, and its pending states share the
  // Button primitive with the Connect sheet.
  resolve(frontend, "src/components/Button.tsx"),
  resolve(frontend, "src/screens/LoginPage.tsx"),
  resolve(frontend, "src/screens/login/useNativeGithubAuth.ts"),
  resolve(frontend, "src/components/__tests__/Button.test.tsx"),
  resolve(frontend, "src/screens/__tests__/LoginPagePendingState.test.tsx"),
  resolve(frontend, "src/screens/login/__tests__/useNativeGithubAuthPending.test.tsx"),
  resolve(repo, "docs/Product.md"),
  // Chat attachments: the composer's image rules, the copy for a failed or
  // refused upload, and the merge snapshots sent as attached files.
  resolve(frontend, "src/lib/chatAttachments.ts"),
  resolve(frontend, "src/lib/chatAttachmentPreviews.ts"),
  resolve(components, "useChatComposerAttachments.ts"),
  resolve(components, "workspaceFileStaleMerge.ts"),
  resolve(repo, "docs/Chat-Attachments.md"),
  // The landing hero is where a first visit starts: its copy, the example's
  // scripted turn and the brand notes behind them.
  resolve(frontend, "src/screens/LandingPage.tsx"),
  resolve(frontend, "src/screens/landing/LandingHero.tsx"),
  resolve(frontend, "src/screens/landing/LandingCub.tsx"),
  resolve(frontend, "src/screens/landing/LandingSessionDeck.tsx"),
  resolve(frontend, "src/screens/landing/LandingStudioWindow.tsx"),
  resolve(frontend, "src/screens/landing/landingTurnScript.ts"),
  resolve(repo, "docs/Brand.md"),
  // The marketing pages around it: the shared header, the news page and the
  // loading screen a first visit may see before any of it.
  resolve(frontend, "src/components/MarketingHeader.tsx"),
  resolve(frontend, "src/screens/NewsPage.tsx"),
  resolve(frontend, "src/components/EntryLoadingScreen.tsx"),
];

// Lines that are agent prompts, not labels: the assistant is asked politely
// on purpose. Everything else with "please" is a UI string and fails.
const PROMPT_LINE_ALLOWLIST = [/merge my edits into the latest workspace version/i, /get the project back to a clean state/i];

describe("first-run copy gate", () => {
  it.each(GATED_FILES.map((file) => [file.slice(repo.length + 1), file]))(
    "%s carries no em-dash",
    (_label, file) => {
      expect(existsSync(file), file).toBe(true);
      const source = readFileSync(file, "utf8");
      const offenders = source
        .split("\n")
        .map((line, index) => [index + 1, line] as const)
        .filter(([, line]) => line.includes("\u2014"));
      expect(offenders, offenders.map(([line, text]) => `${line}: ${text.trim()}`).join("\n")).toEqual([]);
    },
  );

  it.each(GATED_FILES.map((file) => [file.slice(repo.length + 1), file]))(
    "%s says no please to the user",
    (_label, file) => {
      const source = readFileSync(file, "utf8");
      const offenders = source
        .split("\n")
        .map((line, index) => [index + 1, line] as const)
        .filter(([, line]) => /\bplease\b/i.test(line))
        // Tests asserting the absence of the word are not the word.
        .filter(([, line]) => !/not\.toContain\("please"\)/.test(line))
        .filter(([, line]) => !PROMPT_LINE_ALLOWLIST.some((pattern) => pattern.test(line)));
      expect(offenders, offenders.map(([line, text]) => `${line}: ${text.trim()}`).join("\n")).toEqual([]);
    },
  );
});
