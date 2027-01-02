import { useEffect, useMemo, useRef, useState } from "react";
import { NavArrowLeft } from "iconoir-react";
import { humanizeSkillName } from "../../../conversations/skillCommands";
import type { ControllerRuntimeSkillPack } from "../../../services/runtimeController/runtimes";
import { Badge } from "../../../components/Badge";
import { Button, IconButton } from "../../../components/Button";
import { Input } from "../../../components/Input";
import { Text } from "../../../components/Text";
import { StudioDialogHeader } from "../../../components/aria/StudioDialogLayout";
import { StudioDialogModal } from "../../../components/aria/StudioModal";
import {
  accessLine,
  AVAILABLE_FEATURED_CONNECTORS,
  CONNECTOR_CATEGORIES,
  CUSTOM_SKILL_IMPORT,
  FEATURED_CONNECTOR_LIMIT,
  filterConnectors,
  isConnectorAvailable,
  type Connector,
  type SkillConnector,
} from "./connectors";
import { PluginOAuth } from "./device-auth/PluginOAuth";
import type { ToolSetupBlocker } from "./chatInputAiIntent";
import type { ConnectSheetStage } from "./useConnectSheetState";
import type { ConnectorSkillState } from "./useInstalledSkillNames";

// The one Connect dialog. Stage "browse" (from "More tools" on the card or
// "Browse all tools" in the composer menu) is a search box, a curated
// "Popular" row of bare marks and the full list in category sections; a row
// only reports the connector. A "soon" connector (pack not published yet)
// stays listed, greyed and disabled with a "Soon" Badge, and is left out of
// Popular. A draft offer also lets the person send the message alone.
// Cancel, Close, Escape, Back, "Import custom skill" and
// "Set up again" never send, and the first four stop an Update that is still
// checking the plugin's files (useConnectActions).

type DraftOffer = { text: string; onSendOnly: () => void };

type ConnectSheetProps = {
  isOpen: boolean;
  stage: ConnectSheetStage;
  /** The skill being confirmed; null in the browse stage. */
  target: SkillConnector | null;
  /** True when the confirm stage was reached from the browse stage. */
  showBack: boolean;
  skillStates: ReadonlyMap<string, ConnectorSkillState>;
  includedPacks?: readonly ControllerRuntimeSkillPack[];
  checkingSkills: boolean;
  /** The agent here that can't run a tool's setup: the confirm stage says so in its place. */
  setupBlocker?: ToolSetupBlocker | null;
  pending: boolean;
  /** The host routes every choice, including the custom import footer. */
  onSelect: (connector: Connector) => void;
  onBack: () => void;
  offer?: DraftOffer;
  onConnect: (connector: SkillConnector) => void;
  onUpdate: (connector: SkillConnector) => void;
  onSetUpAgain: (connector: SkillConnector) => void;
  onManageSkills: () => void;
  /** Opens the blocking agent's settings, where its AI is chosen. */
  onChooseAi: () => void;
  onRetry: () => void;
  onClose: () => void;
};

const CODE_CLASS = "inline-block max-w-full break-all rounded bg-slate-100 px-1 py-0.5 text-xxs dark:bg-slate-800";
const MARK_CLASS = "h-4 w-4 flex-none";
// The same hairline as StudioDialogHeader, so both stages match the header in
// the dark theme (a raw slate step would not).
const FOOTER_CLASS =
  "flex flex-wrap items-center justify-between gap-2 border-t border-slate-200/70 pt-3 dark:border-[color:var(--color-studio-dark-divider)]";
// Stage roots take focus after an in-dialog transition. The pressed row or
// mark unmounts with its stage, and react-aria's FocusScope would otherwise
// drop focus on the first tabbable control, the header Close, so a second
// Enter would dismiss the sheet.
const STAGE_ROOT_CLASS = "space-y-3 p-4 outline-none";
// Popular is worth a row only once it can offer a choice. Exported so a test
// can assert the catalogue still clears it: AVAILABLE_FEATURED_CONNECTORS
// sits close to this number, and un-featuring one entry would delete the row
// silently.
export const POPULAR_MIN_AVAILABLE = 2;

function isInstalled(state: ConnectorSkillState | undefined) {
  return state === "installed" || state === "update" || state === "changed";
}

function confirmTitle(name: string, state: ConnectorSkillState | undefined, offer: boolean) {
  if (state === "conflict" || state === "unavailable") return `Check ${name} files`;
  if (offer && isInstalled(state)) return `${name} is already installed`;
  if (state === "update") return `Update ${name}`;
  return state ? `${name} skill is ${ROW_META[state].toLowerCase()}` : `Connect ${name}`;
}

const ROW_META: Record<ConnectorSkillState, string> = {
  installed: "Installed",
  update: "Update available",
  changed: "Installed",
  disabled: "Disabled",
  incomplete: "Incomplete",
  conflict: "Check files",
  unavailable: "Check files",
};
// Shown on hover over a disabled row. It sits on the list item because the
// disabled Button has pointer-events none, so the pointer reaches the item.
const SOON_TITLE = "Coming soon";

// The confirm stage says what the plugin's own small file says at the commit it
// installs (pluginList.json). Of what a plugin may do Instafy enforces nothing
// yet, so no line here may promise it.
function needsLine({ name, plugin, auth }: SkillConnector): string {
  const count = plugin.settings.length;
  if (auth?.kind === "oauth" && !count) return "Use a saved connection or sign in here before setup.";
  if (auth?.kind === "apiKey" && count === 1 && plugin.settings[0] === auth.setting &&
      typeof window !== "undefined" && window.instafyDesktop?.personalBrowserSavePrivateKey) {
    return "If you need a key, Studio can guide you to it. Choose Save key in the private browser or paste it into the masked field.";
  }
  if (count === 0) {
    return plugin.capabilities.browser === "personal"
      ? "Use a private chat in Instafy Desktop. Choose This device and sign in on the site if asked. No API key is needed."
      : "No account or API key is required.";
  }
  // Not how many: some are for one way of signing in, or have a default.
  const values = count === 1 ? `one value from ${name}` : `the values it needs from ${name}, one at a time`;
  return `Setup will ask you for ${values}, in a card you paste into. A value you paste there is saved in this space\u2019s Secrets and never goes into a chat message.`;
}

// Phones must not pop the keyboard when the sheet opens; only a fine pointer
// (mouse or trackpad) gets the search box focused.
function prefersSearchAutoFocus(): boolean {
  try {
    return window.matchMedia?.("(pointer: fine)")?.matches ?? false;
  } catch {
    return false;
  }
}

function searchStatus(trimmedQuery: string, count: number): string {
  if (trimmedQuery.length === 0) {
    return "";
  }
  if (count === 0) {
    return `No available tool matches "${trimmedQuery}".`;
  }
  return `${count} ${count === 1 ? "tool" : "tools"}`;
}

function BrowseStage({
  query,
  onQueryChange,
  focusOnMount,
  skillStates,
  includedPacks = [],
  onSelect,
  onClose,
}: {
  query: string;
  onQueryChange: (value: string) => void;
  /** True when Back brought the list back; the root takes focus unless the search box does. */
  focusOnMount: boolean;
  skillStates: ReadonlyMap<string, ConnectorSkillState>;
  includedPacks?: readonly ControllerRuntimeSkillPack[];
  onSelect: (connector: Connector) => void;
  onClose: () => void;
}) {
  const [autoFocusSearch] = useState(prefersSearchAutoFocus);
  const rootRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!autoFocusSearch && focusOnMount) {
      rootRef.current?.focus();
    }
  }, [autoFocusSearch, focusOnMount]);
  const trimmedQuery = query.trim();
  const matches = useMemo(() => filterConnectors(query), [query]);
  const terms = trimmedQuery.toLowerCase().split(/\s+/);
  const included = trimmedQuery ? includedPacks.filter((pack) => {
    const text = [pack.name, pack.title, pack.summary].join(" ").toLowerCase();
    return terms.every((term) => text.includes(term));
  }) : [];
  const sections = useMemo(
    () =>
      CONNECTOR_CATEGORIES.map((category) => ({
        category,
        connectors: matches.filter((connector) => connector.category === category.id),
      })).filter((section) => section.connectors.length > 0),
    [matches],
  );
  const popular = AVAILABLE_FEATURED_CONNECTORS.slice(0, FEATURED_CONNECTOR_LIMIT);
  const showPopular = trimmedQuery.length === 0 && popular.length >= POPULAR_MIN_AVAILABLE;

  return (
    <div ref={rootRef} tabIndex={-1} className={STAGE_ROOT_CLASS} data-testid="connect-browse-stage">
      <Input
        type="search"
        value={query}
        onChange={(event) => onQueryChange(event.target.value)}
        placeholder="Search tools"
        aria-label="Search tools"
        autoComplete="off"
        autoFocus={autoFocusSearch}
        size="sm"
        radius="xl"
        data-testid="connect-search"
      />
      {/* The list re-renders silently as the query narrows it; this voices the count. */}
      <p role="status" aria-live="polite" className="sr-only" data-testid="connect-search-status">
        {searchStatus(trimmedQuery, matches.length + included.length)}
      </p>
      {showPopular ? (
        <div data-testid="connect-popular">
          {/* "Popular" is the curated featured flag on connectors.ts, not a measurement. */}
          <Text as="p" id="connect-popular-label" variant="caption" tone="muted">
            Popular
          </Text>
          <ul
            className="mt-1.5 flex flex-wrap items-center gap-2"
            aria-labelledby="connect-popular-label"
            data-testid="connect-popular-row"
          >
            {popular.map((connector) => {
              const Mark = connector.mark;
              return (
                <li key={connector.id}>
                  <IconButton
                    variant="outline"
                    size="md"
                    radius="full"
                    className="shadow-none"
                    aria-label={connector.name}
                    title={connector.name}
                    onPress={() => onSelect(connector)}
                    data-testid={`connect-popular-${connector.id}`}
                  >
                    <Mark className="h-4 w-4" aria-hidden="true" />
                  </IconButton>
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}
      {sections.length > 0 ? (
        <div className="space-y-3" data-testid="connect-categories">
          {sections.map(({ category, connectors }) => (
            <div
              key={category.id}
              role="group"
              aria-labelledby={`connect-category-${category.id}`}
              data-testid={`connect-category-${category.id}`}
            >
              <Text as="p" id={`connect-category-${category.id}`} variant="caption" tone="muted">
                {category.label}
              </Text>
              <ul className="mt-1 -mx-1 space-y-0.5">
                {connectors.map((connector) => {
                  const Mark = connector.mark;
                  const soon = !isConnectorAvailable(connector);
                  // "Soon" wins over the installed state and the region: the
                  // pack is not published, so the row cannot lead anywhere yet.
                  // The name keeps the primary tone; the disabled Button's
                  // opacity greys the whole row, as on the chip and menu row,
                  // and a muted tone on top would blend the name too far.
                  const state = connector.kind === "skill" ? skillStates.get(connector.skillName) : null;
                  const meta = state ? ROW_META[state] : connector.region;
                  const metaTestId = `connect-row-${connector.id}-meta`;
                  return (
                    <li key={connector.id} title={soon ? SOON_TITLE : undefined}>
                      <Button
                        variant="ghost"
                        size="sm"
                        radius="xl"
                        className="w-full justify-start px-2.5 text-left"
                        isDisabled={soon}
                        onPress={() => {
                          if (!soon) {
                            onSelect(connector);
                          }
                        }}
                        data-testid={`connect-row-${connector.id}`}
                      >
                        <span className="flex w-full min-w-0 items-center gap-2.5">
                          <Mark className={MARK_CLASS} aria-hidden="true" />
                          <Text
                            as="span"
                            variant="body"
                            tone="primary"
                            className="min-w-0 flex-1 truncate"
                          >
                            {connector.name}
                          </Text>
                          {soon ? (
                            <Badge tone="neutral" size="xs" className="flex-none" data-testid={metaTestId}>
                              Soon
                            </Badge>
                          ) : meta ? (
                            <Text
                              as="span"
                              variant="caption"
                              tone="muted"
                              className="flex-none"
                              data-testid={metaTestId}
                            >
                              {meta}
                            </Text>
                          ) : null}
                        </span>
                      </Button>
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
        </div>
      ) : null}
      {included.length > 0 ? (
        <div data-testid="connect-included">
          <Text as="p" variant="caption" tone="muted" id="connect-included-label">
            Included with Instafy
          </Text>
          <ul aria-labelledby="connect-included-label" className="mt-1 space-y-2">
            {included.map((pack) => (
              <li key={pack.name} className="break-words">
                <Text as="p" variant="body" tone="primary">
                  {pack.title ?? humanizeSkillName(pack.name)}
                </Text>
                {pack.summary ? <Text as="p" variant="caption" tone="secondary">{pack.summary}</Text> : null}
              </li>
            ))}
          </ul>
          <Text as="p" variant="body" tone="secondary" className="mt-2">
            Ask in chat to use {included.length === 1 ? "this skill" : "these skills"}.
          </Text>
        </div>
      ) : null}
      {sections.length === 0 && included.length === 0 ? (
        <div className="space-y-2 py-1" data-testid="connect-empty">
          <Text as="p" variant="body" tone="secondary">
            No available tool matches &quot;{trimmedQuery}&quot;.
          </Text>
          <Text as="p" variant="caption" tone="muted">
            Check Skills for more options once your machine is running.
          </Text>
        </div>
      ) : null}
      <div className={FOOTER_CLASS}>
        <Button
          variant="text"
          tone="muted"
          size="sm"
          radius="xl"
          onPress={() => onSelect(CUSTOM_SKILL_IMPORT)}
          data-testid="connect-paste-link"
        >
          {CUSTOM_SKILL_IMPORT.name}
        </Button>
        <Button
          variant="outline"
          size="sm"
          radius="xl"
          onPress={onClose}
          data-testid="connect-browse-cancel"
        >
          Cancel
        </Button>
      </div>
    </div>
  );
}

function ConfirmStage({
  connector,
  state,
  checkingSkills,
  setupBlocker,
  showBack,
  pending,
  onBack,
  offer,
  onConnect,
  onUpdate,
  onSetUpAgain,
  onManageSkills,
  onChooseAi,
  onRetry,
  onClose,
}: {
  connector: SkillConnector;
  state: ConnectorSkillState | undefined;
  checkingSkills: boolean;
  setupBlocker: ToolSetupBlocker | null;
  showBack: boolean;
  pending: boolean;
  onBack: () => void;
  offer?: DraftOffer;
  onConnect: (connector: SkillConnector) => void;
  onUpdate: (connector: SkillConnector) => void;
  onSetUpAgain: (connector: SkillConnector) => void;
  onManageSkills: () => void;
  onChooseAi: () => void;
  onRetry: () => void;
  onClose: () => void;
}) {
  const { plugin } = connector;
  const skillPath = `.agents/skills/${connector.skillName}`;
  const installed = isInstalled(state);
  const rootRef = useRef<HTMLDivElement>(null);
  // A confirm opened from a chip or menu row keeps the dialog's own mount
  // focus; one reached from the list takes it here.
  useEffect(() => {
    if (showBack) {
      rootRef.current?.focus();
    }
  }, [showBack]);
  // Keep the final upload added by the file picker visible beside a long,
  // scrollable question. This is presentation only, preserving every character.
  const upload = offer?.text.match(/(?:^|\n)`uploads\/[\p{L}\p{N}_-]{1,64}\.[a-z0-9]{1,8}`$/u);
  return (
    <div ref={rootRef} tabIndex={-1} className={STAGE_ROOT_CLASS} data-testid="connect-confirm-stage">
      {offer && (
        <blockquote
          className="break-words rounded-xl bg-slate-950/[0.04] px-3 py-2 text-sm dark:bg-white/[0.06]"
          data-testid="connect-draft"
        >
          <span className="block max-h-24 overflow-y-auto whitespace-pre-wrap">{offer.text.slice(0, upload?.index)}</span>
          {upload && <code className="block break-all text-xs">{upload[0]}</code>}
        </blockquote>
      )}
      {setupBlocker ? (
        // Before anything about the files: no answer about those changes it.
        <Text as="p" variant="body" tone="secondary" data-testid="connect-confirm-blocked-line">
          {setupBlocker.agentName} uses {setupBlocker.aiLabel}, which can’t set up tools yet. Choose
          another AI for {setupBlocker.agentName} in Your AI, then connect {connector.name}.
        </Text>
      ) : checkingSkills ? (
        <Text as="p" variant="body" tone="secondary" role="status">Checking skill files…</Text>
      ) : state === "unavailable" ? (
        <Text as="p" variant="body" tone="secondary" role="status">
          Couldn’t check the skill files. Make sure your machine is running and try again. If this keeps happening, reload Studio.
        </Text>
      ) : state === "conflict" ? (
        <Text as="p" variant="body" tone="secondary">
          Check <code className={CODE_CLASS}>{skillPath}</code> for a missing or duplicate skill file.
          Keep just one of SKILL.md or SKILL.disabled.md. Move the folder somewhere safe before a fresh install.
        </Text>
      ) : state === "disabled" ? (
        <Text as="p" variant="body" tone="secondary">
          Turn on {connector.name} in Skills, then come back here to run setup.
        </Text>
      ) : state === "incomplete" ? (
        <Text as="p" variant="body" tone="secondary">
          The {connector.name} skill is missing <code className={CODE_CLASS}>{plugin.entry}</code>.
          Save a copy of any edits before uninstalling in Skills. Uninstalling removes the whole
          skill folder. Then choose Connect a tool to install it again.
        </Text>
      ) : installed && offer ? (
        <Text as="p" variant="body" tone="secondary" data-testid="connect-confirm-install-line">
          You can send your message without changing the existing files for {connector.name}.
        </Text>
      ) : installed && state !== "update" ? (
        <Text as="p" variant="body" tone="secondary" data-testid="connect-confirm-install-line">
          Installed in <code className={CODE_CLASS}>{skillPath}</code>.{" "}
          {state === "installed"
            ? `Version ${plugin.version} is up to date.`
            // Also when the listing has no fingerprints to compare.
            : "Studio can\u2019t tell which version it is. Files may be edited, newer or missing, so Studio won\u2019t replace them."}{" "}
          {plugin.settings.length ? "Run setup in chat to check account access." : needsLine(connector)}
        </Text>
      ) : (
        <>
          {state === "update" ? (
            <Text as="p" variant="body" tone="secondary" data-testid="connect-confirm-install-line">
              Version {plugin.version} replaces the files in <code className={CODE_CLASS}>{skillPath}</code>.
              What you made with it stays as it is, and so do this space’s Secrets.
            </Text>
          ) : (
            <>
              <Text as="p" variant="body" tone="secondary" data-testid="connect-confirm-install-line">
                {plugin.description} {offer
                  ? "Instafy will set it up and continue your request in this chat."
                  : "Setup runs here, in this chat."}
              </Text>
              <Text as="p" variant="caption" tone="muted" data-testid="connect-confirm-needs-line">
                {needsLine(connector)}
              </Text>
            </>
          )}
          <Text as="p" variant="caption" tone="muted" data-testid="connect-confirm-access-line">
            {accessLine(connector)}
          </Text>
          <details className="text-xs text-slate-500 dark:text-slate-400" data-testid="connect-confirm-details">
            <summary className="w-fit cursor-pointer rounded-md py-1 font-medium focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary-500 pointer-coarse:py-3.5">
              Details
            </summary>
            <p>
              Version {plugin.version} from {plugin.repo}, license {plugin.license}. Its files go to{" "}
              <code className={CODE_CLASS}>{skillPath}</code>.
            </p>
            {plugin.settings.length ? (
              <>
                <p className="mt-1">Settings it can use:</p>
                <ul className="mt-1 flex flex-wrap gap-1">
                  {plugin.settings.map((setting) => (
                    <li key={setting}><code className={CODE_CLASS}>{setting}</code></li>
                  ))}
                </ul>
              </>
            ) : null}
          </details>
        </>
      )}
      {connector.auth?.kind === "oauth" && !setupBlocker && !checkingSkills && !pending &&
        (!state || state === "installed") && <PluginOAuth connector={connector} />}
      <div className={FOOTER_CLASS}>
        <div>
          {showBack ? (
            <Button
              variant="ghost"
              size="sm"
              radius="xl"
              className="-ml-2.5 gap-1"
              onPress={onBack}
              data-testid="connect-confirm-back"
            >
              <NavArrowLeft className="h-4 w-4" aria-hidden="true" />
              Back
            </Button>
          ) : null}
        </div>
        <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
          <Button
            variant="outline"
            size="sm"
            radius="xl"
            onPress={offer?.onSendOnly ?? onClose}
            isDisabled={Boolean(offer && pending)}
            data-testid={offer ? "connect-send-only" : "connect-confirm-cancel"}
          >
            {offer ? "Send only" : "Cancel"}
          </Button>
          {setupBlocker ? (
            <Button variant="primary" size="sm" radius="xl" onPress={onChooseAi} data-testid="connect-choose-ai">
              Choose another AI
            </Button>
          ) : checkingSkills ? null : state === "unavailable" || state === "conflict" ? (
            <Button variant="primary" size="sm" radius="xl" onPress={onRetry} data-testid="connect-confirm-retry">
              Try again
            </Button>
          ) : state === "disabled" || state === "incomplete" ? (
            <Button variant="primary" size="sm" radius="xl" onPress={onManageSkills} data-testid="connect-manage-skills">
              Manage skills
            </Button>
          ) : installed && !offer ? (
            <Button
              variant={state === "update" ? "outline" : "primary"}
              size="sm"
              radius="xl"
              onPress={() => onSetUpAgain(connector)}
              data-testid="connect-confirm-set-up-again"
            >
              Set up again
            </Button>
          ) : null}
          {setupBlocker || checkingSkills || (state && (offer || state !== "update")) ? null : (
            // Close and Escape stay live
            // while this one waits: once the line is on its way, closing the
            // sheet is harmless, because the flow's toast still reports.
            // isPending (not isDisabled) keeps the button focusable so a
            // keyboard user's focus, the dialog's Escape handler and the Tab
            // cycle survive the wait; presses are ignored and aria-disabled
            // is set.
            <Button
              variant="primary"
              size="sm"
              radius="xl"
              onPress={() => (state === "update" ? onUpdate(connector) : onConnect(connector))}
              isPending={pending}
              data-testid="connect-confirm-submit"
            >
              {state === "update" ? "Update" : offer ? "Connect and send" : "Connect"}
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}

export function ConnectSheet({
  isOpen,
  stage,
  target,
  showBack,
  skillStates,
  includedPacks = [],
  checkingSkills,
  setupBlocker = null,
  pending,
  onSelect,
  onBack,
  offer,
  onConnect,
  onUpdate,
  onSetUpAgain,
  onManageSkills,
  onChooseAi,
  onRetry,
  onClose,
}: ConnectSheetProps) {
  // The query lives on the sheet, not the stage, so Back returns to the list
  // as it was; it resets when the sheet closes.
  const [query, setQuery] = useState("");
  // True once Back has shown the list again during this opening: the browse
  // root then takes focus on mount (see STAGE_ROOT_CLASS).
  const [returnedFromConfirm, setReturnedFromConfirm] = useState(false);
  useEffect(() => {
    if (!isOpen) {
      setQuery("");
      setReturnedFromConfirm(false);
    }
  }, [isOpen]);
  const handleBack = () => {
    setReturnedFromConfirm(true);
    onBack();
  };

  const confirming = stage === "confirm" && target !== null;
  const state = target && !setupBlocker ? skillStates.get(target.skillName) : undefined;
  const Mark = confirming && target ? target.mark : null;
  const title = confirming && target
    ? confirmTitle(target.name, state, Boolean(offer))
    : "Connect a tool";

  return (
    <StudioDialogModal
      isOpen={isOpen}
      isDismissable
      onOpenChange={(open) => {
        if (!open) {
          onClose();
        }
      }}
      className="h-[100dvh] min-h-0 overflow-hidden"
      modalClassName="min-h-0 max-h-full w-full max-w-md overflow-y-auto overscroll-contain"
      dialogAriaLabel={title}
      data-testid="connect-sheet"
    >
      <StudioDialogHeader
        title={title}
        wrapTitle
        leading={
          Mark ? (
            <Mark
              className="mt-0.5 h-5 w-5 flex-none text-slate-500 dark:text-slate-400"
              aria-hidden="true"
            />
          ) : undefined
        }
        onClose={onClose}
        closeLabel="Close"
      />
      {confirming && target ? (
        <ConfirmStage
          connector={target}
          state={state}
          checkingSkills={checkingSkills}
          setupBlocker={setupBlocker}
          showBack={showBack}
          pending={pending}
          onBack={handleBack}
          offer={offer}
          onConnect={onConnect}
          onUpdate={onUpdate}
          onSetUpAgain={onSetUpAgain}
          onManageSkills={onManageSkills}
          onChooseAi={onChooseAi}
          onRetry={onRetry}
          onClose={onClose}
        />
      ) : (
        <BrowseStage
          query={query}
          onQueryChange={setQuery}
          focusOnMount={returnedFromConfirm}
          skillStates={skillStates}
          includedPacks={includedPacks}
          onSelect={onSelect}
          onClose={onClose}
        />
      )}
    </StudioDialogModal>
  );
}
