import { useCallback, useId, useMemo, useRef, useState, type ReactNode } from "react";
import {
  Bookmark,
  Brain,
  Cpu,
  CubeScan,
  EditPencil,
  Expand,
  Github,
  Group,
  MagicWand,
  MediaImage,
  Microphone,
  NavArrowLeft,
  NavArrowRight,
  OpenNewWindow,
  PlugTypeC,
  Plus,
  Ruler,
  Safari,
  Search,
  Send,
  SoundHigh,
  SoundOff,
  Terminal,
  Upload,
} from "iconoir-react";
import { DialogTrigger } from "react-aria-components";
import { Badge } from "../../../components/Badge";
import { IconButton } from "../../../components/Button";
import { MenuItemContent } from "../../../components/MenuItemContent";
import { Text } from "../../../components/Text";
import { Toggle } from "../../../components/Toggle";
import type { ContinuousTypingControl } from "./ContinuousTypingStatus";
import { StudioMenuAction, StudioMenuSeparator, moveStudioMenuActionFocus } from "../../../components/aria/StudioMenu";
import { StudioDialogPopover } from "../../../components/aria/StudioPopover";
import { useNativeBackButtonAction } from "../../../native/useNativeBackButtonAction";
import { CHAT_SLASH_COMMANDS } from "../../../conversations/slashCommands";
import { AVAILABLE_FEATURED_CONNECTORS, isConnectorInstalled, type ProductConnector } from "./connectors";

type ComposerActionMenuView = "main" | "commands" | "connect";

const continuousTypingDescription =
  "Personal AI reads your draft and sends requests automatically. May use credits or quota.";
const tabAutocompleteDescription =
  "Personal AI reads your draft to suggest text. Press Tab to accept. May use credits or quota.";

const NO_INSTALLED_SKILLS: ReadonlySet<string> = new Set();

function commandTestId(command: string): string {
  const normalized = command.replace(/^\//, "").replace(/[^a-z0-9]+/gi, "-").replace(/^-+|-+$/g, "");
  return `composer-action-menu-command-${normalized || "root"}`;
}

function ActionRow({
  icon,
  title,
  description,
  onPress,
  end,
  testId,
  disabled = false,
  hoverTitle,
}: {
  icon: ReactNode;
  title: string;
  description?: string;
  onPress: () => void;
  end?: ReactNode;
  testId?: string;
  disabled?: boolean;
  /**
   * Keep the native tooltip on a wrapper so the reason remains reachable
   * even when the action itself is disabled.
   */
  hoverTitle?: string;
}) {
  const row = (
    <StudioMenuAction
      type="button"
      onPress={onPress}
      isDisabled={disabled}
      data-testid={testId}
    >
      <MenuItemContent start={icon} end={end} description={description}>
        {title}
      </MenuItemContent>
    </StudioMenuAction>
  );
  return hoverTitle ? <div title={hoverTitle}>{row}</div> : row;
}

export function ComposerActionMenu({
  disabled = false,
  showBrowserAction = true,
  showNewBrowserAction = true,
  showInviteAction = true,
  pendingNewBrowser,
  onOpenBrowser,
  onOpenNewBrowser,
  onOpenInvite,
  onImportGithubRepo,
  onSelectConnector,
  onBrowseConnectors,
  onConnectAi,
  onAddAgent,
  installedSkillNames = NO_INSTALLED_SKILLS,
  onInsertCommand,
  onQueueMessage,
  onStashDraft,
  onExpandDraft,
  onReturnToDraft,
  queueDisabled = false,
  stashDisabled = false,
  onUploadImage,
  onAddSpaceFile,
  onScanPhotos,
  onMeasureSpace,
  uploadImageDisabled = false,
  uploadImageUnavailableReason = null,
  onInsertSuggestion,
  onStartVoiceInput,
  voiceInputDisabled = false,
  onToggleVoiceReplies,
  voiceRepliesEnabled = false,
  voiceRepliesDisabled = false,
  triggerClassName,
  triggerIconClassName,
  mutationDisabled = false,
  inviteActionLabel = "Invite teammates",
  continuousTyping,
  tabAutocomplete,
}: {
  disabled?: boolean;
  showBrowserAction?: boolean;
  showNewBrowserAction?: boolean;
  showInviteAction?: boolean;
  pendingNewBrowser: boolean;
  onOpenBrowser: () => void;
  onOpenNewBrowser: () => void;
  onOpenInvite: () => void;
  onImportGithubRepo: () => void;
  // "Connect a tool" opens a sub-view of the featured connector rows that can
  // be selected today plus "Browse all tools"; a row press closes the menu and
  // reports the connector, the last row closes the menu and opens the Connect
  // sheet's browse stage. A "soon" connector (pack not published yet) is not
  // listed here: the sheet names it with its Badge. Nothing here sends or
  // prefills.
  onSelectConnector?: (connector: ProductConnector) => void;
  onBrowseConnectors?: () => void;
  // "Connect an AI" closes the menu and opens the Add AI connection dialog, the
  // one Your AI opens: a ChatGPT sign-in or an API key, each of which gets an
  // agent of its own.
  onConnectAi?: () => void;
  onAddAgent?: () => void;
  installedSkillNames?: ReadonlySet<string>;
  onInsertCommand: (command: string) => void;
  onQueueMessage?: () => void;
  onStashDraft?: () => void;
  onExpandDraft?: () => void;
  onReturnToDraft?: () => void;
  queueDisabled?: boolean;
  stashDisabled?: boolean;
  // Image upload and insert suggestion live in this menu on every viewport
  // (Tab also accepts the inline ghost suggestion from the keyboard). The
  // composer passes each handler only while it applies.
  onUploadImage?: () => void;
  onAddSpaceFile?: () => void;
  onScanPhotos?: () => void;
  onMeasureSpace?: () => void;
  uploadImageDisabled?: boolean;
  /** Shown under "Upload image", which is then off, when this server can't store attachments. */
  uploadImageUnavailableReason?: string | null;
  onInsertSuggestion?: () => void;
  onStartVoiceInput?: () => void;
  voiceInputDisabled?: boolean;
  onToggleVoiceReplies?: () => void;
  voiceRepliesEnabled?: boolean;
  voiceRepliesDisabled?: boolean;
  triggerClassName?: string;
  // The trigger's glyph uses the same size as the composer's other controls.
  triggerIconClassName: string;
  mutationDisabled?: boolean;
  inviteActionLabel?: string;
  continuousTyping?: Pick<ContinuousTypingControl, "enabled" | "onToggle" | "disabledReason" | "onCorrectLast"> & Partial<Pick<ContinuousTypingControl, "phase">> | null;
  tabAutocomplete?: { enabled: boolean; onChange: (enabled: boolean) => void };
}) {
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<ComposerActionMenuView>("main");

  const typingDescriptionId = useId();
  const autocompleteDescriptionId = useId();
  const typingDescription = continuousTyping?.disabledReason || continuousTypingDescription;

  const trigger = useRef<HTMLButtonElement>(null);
  const openedByMouse = useRef(false);
  const handleOpenChange = useCallback((nextOpen: boolean) => {
    setOpen(nextOpen);
    if (!nextOpen) {
      setView("main");
      // Escape in a submenu stays on the trigger. From the main menu the
      // next space belongs in the draft, unless focus has moved elsewhere.
      if (view === "main" && openedByMouse.current) {
        requestAnimationFrame(() => requestAnimationFrame(() => {
          if (trigger.current && document.activeElement === trigger.current) {
            onReturnToDraft?.();
          }
        }));
      }
    }
  }, [onReturnToDraft, view]);

  const closeMenu = useCallback(() => {
    setOpen(false);
    setView("main");
  }, []);
  useNativeBackButtonAction(open, () => {
    if (view !== "main") setView("main");
    else closeMenu();
  });

  const visibleCommands = useMemo(
    () => CHAT_SLASH_COMMANDS.filter((command) => !command.hidden),
    [],
  );
  // The menu lists only what can be done now: Queue message and Stash draft
  // appear once there is a draft they can take, not as disabled rows. The send
  // button's own label already says what Enter does.
  const showQueue = !mutationDisabled && Boolean(onQueueMessage) && !queueDisabled;
  const showStash = !mutationDisabled && Boolean(onStashDraft) && !stashDisabled;
  const commandKeyLabel = useMemo(() => {
    if (typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/i.test(navigator.platform)) {
      return "⌘";
    }
    return "Ctrl";
  }, []);

  return (
    <DialogTrigger isOpen={open} onOpenChange={handleOpenChange}>
      <IconButton
        type="button"
        variant="ghost"
        size="md"
        radius="xl"
        ref={trigger}
        onPressStart={event => { openedByMouse.current = event.pointerType === "mouse"; }}
        aria-label="Open composer actions"
        isDisabled={disabled}
        data-testid="composer-action-menu-trigger"
        className={triggerClassName}
      >
        <Plus className={triggerIconClassName} aria-hidden="true" />
      </IconButton>
      <StudioDialogPopover
        placement="top start"
        layout="menu"
        className="w-64"
        data-testid="composer-action-menu"
      >
        {view === "commands" ? (
          <div className="space-y-1" onKeyDown={moveStudioMenuActionFocus}>
            <ActionRow
              icon={<NavArrowLeft className="h-4 w-4" aria-hidden="true" />}
              title="Commands"
              onPress={() => setView("main")}
            />
            {visibleCommands.map((command) => (
              <ActionRow
                key={command.command}
                icon={<Terminal className="h-4 w-4" aria-hidden="true" />}
                title={command.command}
                onPress={() => {
                  closeMenu();
                  onInsertCommand(command.command);
                }}
                testId={commandTestId(command.command)}
              />
            ))}
          </div>
        ) : view === "connect" && onSelectConnector ? (
          <div className="space-y-1" onKeyDown={moveStudioMenuActionFocus}>
            <ActionRow
              icon={<NavArrowLeft className="h-4 w-4" aria-hidden="true" />}
              title="Connect a tool"
              onPress={() => setView("main")}
              testId="composer-action-menu-connect-back"
            />
            {AVAILABLE_FEATURED_CONNECTORS.map((connector) => {
              const Mark = connector.mark;
              const installed = isConnectorInstalled(connector, installedSkillNames);
              return (
                <ActionRow
                  key={connector.id}
                  icon={<Mark className="h-4 w-4" aria-hidden="true" />}
                  title={connector.name}
                  end={
                    installed ? (
                      <Badge tone="success" size="xs">
                        Installed
                      </Badge>
                    ) : undefined
                  }
                  onPress={() => {
                    closeMenu();
                    onSelectConnector(connector);
                  }}
                  testId={`composer-action-menu-connect-${connector.id}`}
                />
              );
            })}
            {onBrowseConnectors ? (
              <ActionRow
                icon={<Search className="h-4 w-4" aria-hidden="true" />}
                title="Browse all tools"
                onPress={() => {
                  closeMenu();
                  onBrowseConnectors();
                }}
                testId="composer-action-menu-connect-browse"
              />
            ) : null}
          </div>
        ) : (
          <div className="space-y-1" onKeyDown={moveStudioMenuActionFocus}>
            {onExpandDraft ? (
              <ActionRow
                icon={<Expand className="h-4 w-4" aria-hidden="true" />}
                title="Expand draft"
                onPress={() => { closeMenu(); onExpandDraft(); }}
                testId="composer-action-menu-expand-draft"
              />
            ) : null}
            {onInsertSuggestion ? (
              <ActionRow
                icon={<MagicWand className="h-4 w-4" aria-hidden="true" />}
                title="Insert suggestion"
                onPress={() => {
                  closeMenu();
                  onInsertSuggestion();
                }}
                testId="composer-action-menu-insert-suggestion"
              />
            ) : null}
            {!mutationDisabled && onUploadImage ? (
              <ActionRow
                icon={<MediaImage className="h-4 w-4" aria-hidden="true" />}
                title="Upload image"
                onPress={() => {
                  closeMenu();
                  onUploadImage();
                }}
                disabled={uploadImageDisabled || Boolean(uploadImageUnavailableReason)}
                description={uploadImageUnavailableReason ?? undefined}
                hoverTitle={uploadImageUnavailableReason ?? undefined}
                testId="composer-action-menu-upload-image"
              />
            ) : null}
            {!mutationDisabled && onAddSpaceFile && <ActionRow
              icon={<Upload className="h-4 w-4" aria-hidden="true" />}
              title="Add file to space"
              onPress={() => { closeMenu(); onAddSpaceFile(); }}
              testId="composer-action-menu-add-space-file" />}
            {!mutationDisabled && onScanPhotos && <ActionRow
              icon={<CubeScan className="h-4 w-4" aria-hidden="true" />}
              title="Scan from photos"
              onPress={() => { closeMenu(); onScanPhotos(); }}
              testId="composer-action-menu-scan-photos" />}
            {!mutationDisabled && onMeasureSpace && <ActionRow
              icon={<Ruler className="h-4 w-4" aria-hidden="true" />}
              title="Measure a space"
              onPress={() => { closeMenu(); onMeasureSpace(); }}
              testId="composer-action-menu-measure-space" />}
            {continuousTyping?.onCorrectLast && !mutationDisabled ? (
              <ActionRow
                icon={<EditPencil className="h-4 w-4" aria-hidden="true" />}
                title="Correct last message"
                onPress={() => {
                  closeMenu();
                  continuousTyping.onCorrectLast?.();
                }}
                testId="composer-action-menu-correct-last"
              />
            ) : null}
            {continuousTyping && !mutationDisabled ? (
              <div
                title={typingDescription}
                className="px-2.5 py-1.5"
              >
                <Toggle
                  label={
                    <span data-testid={continuousTyping.enabled ? "chat-continuous-typing-off" : undefined}>
                      Continuous typing
                    </span>
                  }
                  aria-label="Continuous typing"
                  aria-describedby={typingDescriptionId}
                  description={<span id={typingDescriptionId}>{typingDescription}</span>}
                  isSelected={continuousTyping.enabled}
                  isDisabled={continuousTyping.phase === "sending" || (!continuousTyping.enabled && Boolean(continuousTyping.disabledReason))}
                  onChange={() => {
                    closeMenu();
                    continuousTyping.onToggle();
                  }}
                  data-testid="composer-action-menu-continuous-typing"
                  className="w-full justify-between"
                />
              </div>
            ) : null}
            {tabAutocomplete && !mutationDisabled ? (
              <div className="px-2.5 py-1.5" title={tabAutocompleteDescription}>
                <Toggle
                  label="Tab autocomplete"
                  aria-label="Tab autocomplete"
                  aria-describedby={autocompleteDescriptionId}
                  description={<span id={autocompleteDescriptionId}>{tabAutocompleteDescription}</span>}
                  isSelected={tabAutocomplete.enabled}
                  onChange={enabled => {
                    closeMenu();
                    tabAutocomplete.onChange(enabled);
                  }}
                  data-testid="composer-action-menu-tab-autocomplete"
                  className="w-full justify-between"
                />
              </div>
            ) : null}
            {!mutationDisabled && onStartVoiceInput ? (
              <ActionRow
                icon={<Microphone className="h-4 w-4" aria-hidden="true" />}
                title="Dictate message"
                onPress={() => {
                  closeMenu();
                  onStartVoiceInput();
                }}
                disabled={voiceInputDisabled}
                testId="composer-action-menu-voice-input"
              />
            ) : null}
            {!mutationDisabled && onToggleVoiceReplies ? (
              <ActionRow
                icon={voiceRepliesEnabled ? (
                  <SoundHigh className="h-4 w-4" aria-hidden="true" />
                ) : (
                  <SoundOff className="h-4 w-4" aria-hidden="true" />
                )}
                title={voiceRepliesEnabled ? "Turn off spoken replies" : "Turn on spoken replies"}
                onPress={() => {
                  closeMenu();
                  onToggleVoiceReplies();
                }}
                disabled={voiceRepliesDisabled}
                testId="composer-action-menu-voice-replies"
              />
            ) : null}
            {(onExpandDraft || onInsertSuggestion || (!mutationDisabled && (onUploadImage || onAddSpaceFile || onScanPhotos || onMeasureSpace || onStartVoiceInput || onToggleVoiceReplies))) &&
            (!mutationDisabled || showInviteAction) ? (
              <StudioMenuSeparator />
            ) : null}
            {showQueue && onQueueMessage ? (
              <ActionRow
                icon={<Send className="h-4 w-4" aria-hidden="true" />}
                title="Queue message"
                onPress={() => {
                  closeMenu();
                  onQueueMessage();
                }}
                end={
                  <Text as="kbd" variant="captionSmall" tone="inherit" aria-label={`${commandKeyLabel} plus Enter`} className="font-sans">
                    {commandKeyLabel} ↵
                  </Text>
                }
                testId="composer-action-menu-queue"
              />
            ) : null}
            {showStash && onStashDraft ? (
              <ActionRow
                icon={<Bookmark className="h-4 w-4" aria-hidden="true" />}
                title="Stash draft"
                onPress={() => {
                  closeMenu();
                  onStashDraft();
                }}
                end={
                  <Text as="kbd" variant="captionSmall" tone="inherit" aria-label={`${commandKeyLabel} plus Shift plus Enter`} className="font-sans">
                    {commandKeyLabel} ⇧ ↵
                  </Text>
                }
                testId="composer-action-menu-stash"
              />
            ) : null}
            {showQueue || showStash ? <StudioMenuSeparator /> : null}
            {!mutationDisabled ? (
              <ActionRow
                icon={<Github className="h-4 w-4" aria-hidden="true" />}
                title="Import GitHub repo"
                onPress={() => {
                  closeMenu();
                  onImportGithubRepo();
                }}
                testId="composer-action-menu-import-github"
              />
            ) : null}
            {!mutationDisabled && onSelectConnector ? (
              <ActionRow
                icon={<PlugTypeC className="h-4 w-4" aria-hidden="true" />}
                title="Connect a tool"
                onPress={() => setView("connect")}
                end={<NavArrowRight className="h-4 w-4" aria-hidden="true" />}
                testId="composer-action-menu-connect"
              />
            ) : null}
            {!mutationDisabled && onConnectAi ? (
              <ActionRow
                icon={<Cpu className="h-4 w-4" aria-hidden="true" />}
                title="Connect an AI"
                onPress={() => {
                  closeMenu();
                  onConnectAi();
                }}
                testId="composer-action-menu-add-ai"
              />
            ) : null}
            {!mutationDisabled && onAddAgent ? (
              <ActionRow
                icon={<Brain className="h-4 w-4" aria-hidden="true" />}
                title="Add agent"
                onPress={() => {
                  closeMenu();
                  onAddAgent();
                }}
                testId="composer-action-menu-add-agent"
              />
            ) : null}
            {!mutationDisabled && showBrowserAction ? (
              <ActionRow
                icon={<Safari className="h-4 w-4" aria-hidden="true" />}
                title="Open browser"
                onPress={() => {
                  closeMenu();
                  onOpenBrowser();
                }}
                testId="composer-action-menu-open-browser"
              />
            ) : null}
            {!mutationDisabled && showNewBrowserAction ? (
              <ActionRow
                icon={<OpenNewWindow className="h-4 w-4" aria-hidden="true" />}
                title="Ask AI for a new tab"
                description="Uses your next message to request another tab."
                onPress={() => {
                  closeMenu();
                  onOpenNewBrowser();
                }}
                end={
                  pendingNewBrowser ? (
                    <Badge tone="info" size="xs">
                      Next
                    </Badge>
                  ) : null
                }
                testId="composer-action-menu-open-new-browser"
              />
            ) : null}
            {showInviteAction ? (
              <ActionRow
                icon={<Group className="h-4 w-4" aria-hidden="true" />}
                title={inviteActionLabel}
                onPress={() => {
                  closeMenu();
                  onOpenInvite();
                }}
                testId="composer-action-menu-invite"
              />
            ) : null}
            {!mutationDisabled ? (
              <ActionRow
                icon={<Terminal className="h-4 w-4" aria-hidden="true" />}
                title="Commands"
                onPress={() => setView("commands")}
                end={<NavArrowRight className="h-4 w-4" aria-hidden="true" />}
                testId="composer-action-menu-commands"
              />
            ) : null}
          </div>
        )}
      </StudioDialogPopover>
    </DialogTrigger>
  );
}
