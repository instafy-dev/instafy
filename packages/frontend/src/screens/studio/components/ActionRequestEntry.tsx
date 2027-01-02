import { useCallback, useContext, useMemo, useRef, useState } from "react";
import { Key, MapPin, NavArrowDown, Terminal, WebWindow } from "iconoir-react";
import { Button } from "../../../components/Button";
import { Input } from "../../../components/Input";
import { Text } from "../../../components/Text";
import { StudioListBox, StudioListBoxItem } from "../../../components/aria/StudioListBox";
import { StudioPopover } from "../../../components/aria/StudioPopover";
import { useStatus } from "../../../status/useStatus";
import {
  BrowserRequestHostContext,
  browserRequestDestinations,
  browserRequestFromMessage,
  browserRequestJobId,
  browserRequestKey,
  browserRequestTransport,
  browserRequestUnavailableReason,
} from "./browserRequest";
import { ChatActionCard, type ChatActionCardAction } from "./ChatActionCard";
import { TurnActivityLine } from "./TurnActivityLine";
import { THINKING_LINE, WORKING_LINE } from "./turnActivity";
import type { ChatMessage } from "../types";
import { isRecord } from "../../../utils/isRecord";

type ParsedActionRequest = {
  testId: string | null;
  icon: "terminal" | "key" | "location" | "preview" | null;
  overline: string | null;
  title: string | null;
  description: string | null;
  context: string | null;
  input: ParsedActionRequestInput | null;
  actions: ParsedActionRequestAction[];
};

type ParsedActionRequestInput = {
  placeholder: string | null;
  testId: string | null;
  options: ParsedActionRequestOption[] | null;
};

type ParsedActionRequestOption = {
  value: string;
  label: string;
};

type ParsedActionRequestAction = {
  id: string;
  label: string;
  variant: "primary" | "outline" | "ghost";
  href: string | null;
  eventName: string | null;
  args: unknown[];
  usesInput: boolean;
  timeoutMs: number;
  busyLabel: string | null;
  successToast: string | null;
  testId: string | null;
};

function readString(record: Record<string, unknown>, keys: string[]): string | null {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) {
      return value.trim();
    }
  }
  return null;
}

function readNumber(record: Record<string, unknown>, keys: string[]): number | null {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value)) {
      return value;
    }
    if (typeof value === "string" && value.trim().length > 0) {
      const parsed = Number(value);
      if (!Number.isNaN(parsed)) {
        return parsed;
      }
    }
  }
  return null;
}

function readBoolean(record: Record<string, unknown>, keys: string[]): boolean {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "boolean") {
      return value;
    }
    if (typeof value === "string") {
      const normalized = value.trim().toLowerCase();
      if (normalized === "true") {
        return true;
      }
      if (normalized === "false") {
        return false;
      }
    }
  }
  return false;
}

function parseInputOptions(options: unknown): ParsedActionRequestOption[] | null {
  if (!Array.isArray(options)) {
    return null;
  }
  const parsed: ParsedActionRequestOption[] = [];
  for (const entry of options) {
    if (!entry || !isRecord(entry)) {
      continue;
    }
    const value = typeof entry.value === "string" ? entry.value.trim() : "";
    const label = typeof entry.label === "string" ? entry.label.trim() : value;
    if (!value) {
      continue;
    }
    parsed.push({ value, label: label || value });
    if (parsed.length >= 200) {
      break;
    }
  }
  return parsed;
}

function parseActionRequestDetails(details: Record<string, unknown> | null | undefined): ParsedActionRequest | null {
  if (!details || !isRecord(details)) {
    return null;
  }

  const testId = readString(details, ["testId", "test_id", "cardTestId", "card_test_id"]);
  const icon = readString(details, ["icon", "iconName", "icon_name"]);
  const parsedIcon = icon ? (icon.trim().toLowerCase() as ParsedActionRequest["icon"]) : null;

  const overline = readString(details, ["overline", "label", "eyebrow"]);
  const title = readString(details, ["title", "heading"]);
  const description = readString(details, ["description", "detail", "body"]);
  const context = readString(details, ["context", "contextText", "context_text"]);
  const inputType = readString(details, ["inputType", "input_type"])?.toLowerCase() ?? "";
  const inputPlaceholder = readString(details, ["inputPlaceholder", "input_placeholder", "inputHint", "input_hint"]);
  const inputTestId = readString(details, ["inputTestId", "input_test_id"]);
  const rawInputOptions =
    details["inputOptions"] ?? details["input_options"] ?? details["options"] ?? details["selectOptions"] ?? null
  const parsedOptions = parseInputOptions(rawInputOptions);
  const shouldUseSelect = inputType === "select" || inputType === "dropdown" || parsedOptions !== null;
  const inputOptions = shouldUseSelect ? (parsedOptions ?? []) : null;
  const input =
    inputPlaceholder || inputTestId || inputOptions !== null
      ? { placeholder: inputPlaceholder, testId: inputTestId, options: inputOptions }
      : null;

  const rawActions = Array.isArray(details["actions"]) ? details["actions"] : null;
  const actions: ParsedActionRequestAction[] = [];
  if (rawActions) {
    for (const entry of rawActions) {
      if (!entry || !isRecord(entry)) {
        continue;
      }
      const label = readString(entry, ["label", "title", "text"]);
      if (!label) {
        continue;
      }
      const id = readString(entry, ["id", "key"]) ?? label.toLowerCase().replace(/\s+/g, "-");
      const rawVariant = readString(entry, ["variant"])?.toLowerCase() ?? "";
      const variant: ParsedActionRequestAction["variant"] =
        rawVariant === "primary" || rawVariant === "outline" || rawVariant === "ghost"
          ? rawVariant
          : "outline";
      const href = readString(entry, ["href", "url"]);
      const eventName = readString(entry, ["event", "eventName", "event_name"]);
      const args = Array.isArray(entry["args"]) ? entry["args"] : [];
      const usesInput = readBoolean(entry, ["usesInput", "uses_input", "withInput", "with_input"]);
      const timeoutMs = Math.max(250, readNumber(entry, ["timeoutMs", "timeout_ms"]) ?? 15_000);
      const busyLabel = readString(entry, ["busyLabel", "busy_label", "loadingLabel", "loading_label"]);
      const successToast = readString(entry, ["successToast", "success_toast"]);
      const actionTestId = readString(entry, ["testId", "test_id"]);

      actions.push({
        id,
        label,
        variant,
        href,
        eventName,
        args,
        usesInput,
        timeoutMs,
        busyLabel,
        successToast,
        testId: actionTestId,
      });
    }
  }

  if (!title && actions.length === 0) {
    return null;
  }

  return {
    testId,
    icon:
      parsedIcon === "terminal" || parsedIcon === "key" || parsedIcon === "location" || parsedIcon === "preview"
        ? parsedIcon
        : null,
    overline,
    title,
    description,
    context,
    input,
    actions,
  };
}

function resolveIcon(icon: ParsedActionRequest["icon"]) {
  switch (icon) {
    case "terminal":
      return <Terminal className="h-4 w-4 text-slate-500 dark:text-slate-400" aria-hidden="true" />;
    case "key":
      return <Key className="h-4 w-4 text-slate-500 dark:text-slate-400" aria-hidden="true" />;
    case "location":
      return <MapPin className="h-4 w-4 text-slate-500 dark:text-slate-400" aria-hidden="true" />;
    case "preview":
      return <WebWindow className="h-4 w-4 text-slate-500 dark:text-slate-400" aria-hidden="true" />;
    default:
      return null;
  }
}

export function ActionRequestEntry({
  message,
  details,
}: {
  message: ChatMessage;
  details: Record<string, unknown> | null;
}) {
  const { showStatus } = useStatus();
  const parsed = useMemo(() => parseActionRequestDetails(details), [details]);
  // A request_browser card names where its task is headed, so the press is
  // consent to a destination the person can see, and it cannot be pressed
  // where no browser can open. The host comes from the task's text, not from
  // the page the browser reached, so the card never says the site opened.
  const browserHost = useContext(BrowserRequestHostContext);
  const browserRequest = useMemo(() => browserRequestFromMessage(message), [message]);
  const browserDestinations = useMemo(
    () => (browserRequest ? browserRequestDestinations(browserRequest.task) : []),
    [browserRequest],
  );
  const browserUnavailable =
    browserRequest && browserHost ? browserRequestUnavailableReason(browserRequest, browserHost) : null;
  // A browser card shows only while it needs the person: its button, with
  // the site and the reason Studio did not open it by itself. While Studio
  // opens it by itself it reads as the turn's one line. Once Instafy's
  // browser opened for it, by Studio or by the person's press, it leaves the
  // chat, also after a reload, so it is never offered again: the
  // continuation's one line and the browser turn's own line are the record
  // (routedBrowserFold.ts takes it out of the transcript). A card a newer card
  // followed leaves too: the newer one carries the task on.
  const browserKey = browserRequest ? browserRequestKey(message) : null;
  const browserCardState = browserKey ? browserHost?.cardStates?.get(browserKey) ?? null : null;
  const browserOpened = Boolean(browserKey &&
    (browserHost?.continuedKeys?.has(browserKey) || browserCardState?.kind === "opened"));
  // A message Octo sent straight to the browser keeps its line until a turn
  // that carries it on shows something (routedBrowserFold.ts). It reads
  // "Thinking…": nothing has opened a page yet, and that turn may open none
  // (it can hand the message to the building turn). Once it has, the message
  // is passing to the building turn: "Working…" until that turn shows something.
  const browserOpening = Boolean(browserKey && (browserRequest?.routed
    ? browserCardState?.kind === "opening" || browserHost?.routedWaitingKeys?.has(browserKey)
    : browserCardState?.kind === "opening" && !browserOpened));
  const browserHandedOver = Boolean(browserKey && browserRequest?.routed && browserHost?.routedHandedOverKeys?.has(browserKey));
  const browserSuperseded = Boolean(browserKey && browserHost?.newestCardKey && browserHost.newestCardKey !== browserKey);
  const browserReason = browserCardState?.kind === "button" && !browserUnavailable ? browserCardState.reason : null;
  const [manualKey, setManualKey] = useState<string | null>(null);
  const [busyActionId, setBusyActionId] = useState<string | null>(null);
  const [inputValue, setInputValue] = useState("");
  const [selectOpen, setSelectOpen] = useState(false);
  const selectTriggerRef = useRef<HTMLButtonElement | null>(null);

  const handlePress = useCallback(
    async (action: ParsedActionRequestAction) => {
      if (busyActionId) {
        return;
      }
      const trimmedInput = inputValue.trim();
      if (action.usesInput && !trimmedInput) {
        showStatus("Provide the required input first.", "error", 4000);
        return;
      }
      setBusyActionId(action.id);
      try {
        if (action.href) {
          try {
            window.open(action.href, "_blank", "noopener,noreferrer");
          } catch {
            showStatus("Unable to open the link.", "error", 5000);
          }
          return;
        }

        if (action.eventName) {
          const trimmed = action.eventName.trim();
          if (!trimmed.startsWith("instafy:")) {
            showStatus("Unsupported action configured.", "error", 5000);
            return;
          }
          if (typeof window === "undefined") {
            showStatus("This action is only available in the browser.", "error", 5000);
            return;
          }
          const args = action.usesInput ? [...action.args, trimmedInput] : action.args;
          const detail: {
            messageId: string;
            args: unknown[];
            input: string | null;
            completion?: Promise<unknown> | null;
          } = {
            messageId: message.id,
            args,
            input: action.usesInput ? trimmedInput : null,
            completion: null,
          };
          window.dispatchEvent(
            new CustomEvent(trimmed, {
              detail,
            }),
          );
          if (detail.completion) {
            try {
              await detail.completion;
            } catch {
              return;
            }
          }
          if (action.successToast) {
            showStatus(action.successToast, "info", 3000);
          }
          return;
        }

        showStatus("No action configured.", "error", 4000);
      } finally {
        setBusyActionId(null);
      }
    },
    [busyActionId, inputValue, message.id, showStatus]
  );

  if (browserOpening) {
    return (
      <div className="space-y-1" data-testid="browser-request-opening">
        <TurnActivityLine
          text={browserRequest?.routed ? (browserHandedOver ? WORKING_LINE : THINKING_LINE) : "Opening Instafy's browser…"}
          live
          animate
          interactive={false}
          detailsOpen={false}
          detailsId=""
          onToggleDetails={() => {}}
        />
        {browserCardState?.kind === "opening" && browserCardState.note ? (
          <Text as="div" variant="caption" tone="muted" data-testid="browser-request-opening-note">
            {browserCardState.note}
          </Text>
        ) : null}
      </div>
    );
  }
  if (browserOpened || browserSuperseded) {
    return null;
  }

  if (!parsed) {
    if (message.content.trim().length === 0) {
      return null;
    }
    return (
      <ChatActionCard
        title={message.content.trim()}
        actions={[
          {
            id: "open-external",
            label: "Open",
            variant: "outline",
            onPress: () => {},
            isDisabled: true,
          },
        ]}
      />
    );
  }

  // Keep the worker's existing browser handoff and all its approval checks.
  // Choosing manual entry only moves focus, without sending a chat reply.
  if (browserRequest?.credentialSetup && browserKey) {
    const open = parsed.actions.find(action => action.eventName === "instafy:request-browser" && !action.href);
    if (!open || manualKey === browserKey || browserDestinations.length !== 1) return null;
    const shared = browserRequestTransport(browserRequest, browserHost?.transport ?? "shared", browserHost) === "shared";
    const manual = () => {
      const job = browserRequestJobId(message);
      if (!job) return;
      // A setup may ask for public settings alongside its key. Only
      // focus a masked input or the provider's existing Add secret control.
      for (const card of document.querySelectorAll<HTMLElement>("[data-credential-job]")) {
        if (card.dataset.credentialJob !== job) continue;
        const target = card.querySelector<HTMLElement>("[data-credential-target]:not(:disabled)");
        if (target) {
          browserHost?.cancelPendingGuide?.(job);
          target.focus();
          setManualKey(browserKey);
          return;
        }
      }
      showStatus("Use this space’s Secrets to manage access.", "info", 3000);
    };
    return (
      <ChatActionCard
        testId="browser-request-card"
        title={<>Want help connecting to <span className="break-all" data-testid="browser-request-destination">{browserDestinations[0]}</span>?</>}
        description={shared
          ? "I’ll guide you to settings in the shared browser. Others can watch. Sign in yourself and reveal keys only in your own private tab."
          : browserRequest.setupUrl && window.instafyDesktop?.personalBrowserSetPrivateEntry
          ? "Sign in yourself. Octo can continue once when you’re back on this site. Use Enter key privately to save the key without showing it to Octo."
          : "I’ll guide you to settings in Instafy’s browser. Sign in yourself and reveal keys only in your own private tab."}
        actions={[
          {
            id: open.id, label: "Yes, guide me", variant: "primary", onPress: () => void handlePress(open),
            isDisabled: !!busyActionId || !!browserUnavailable, isLoading: !!busyActionId,
            loadingLabel: open.busyLabel, testId: "browser-request-continue",
          },
          {
            id: "manual", label: "I’ll provide it myself", onPress: manual,
            isDisabled: !!busyActionId && !(shared && browserHost?.cancelPendingGuide), testId: "browser-request-manual",
          },
        ]}
      >
        {browserUnavailable || browserReason ? (
          <Text as="div" variant="caption" tone="muted">{browserUnavailable || browserReason}</Text>
        ) : null}
      </ChatActionCard>
    );
  }

  const actions: ChatActionCardAction[] = parsed.actions.map((action) => ({
    id: action.id,
    label: action.label,
    variant: action.variant,
    onPress: () => void handlePress(action),
    isDisabled:
      busyActionId !== null ||
      (action.usesInput && inputValue.trim().length === 0) ||
      (browserUnavailable !== null && action.eventName === "instafy:request-browser"),
    isLoading: busyActionId === action.id,
    loadingLabel: action.busyLabel,
    testId: action.testId ?? undefined,
  }));

  const fallbackTitle = parsed.title ?? message.content.trim() ?? "Action required";
  const icon = resolveIcon(parsed.icon);

  return (
    <ChatActionCard
      testId={parsed.testId ?? undefined}
      icon={icon}
      overline={parsed.overline}
      title={fallbackTitle}
      // A browser card says what it is for, never what pressing it does:
      // Studio opens it by itself where it can. Older cards carry a line
      // about that; it is not shown.
      description={browserRequest ? null : parsed.description}
      children={
        parsed.input || parsed.context || browserDestinations.length > 0 || browserUnavailable || browserReason ? (
          <div className="space-y-2">
            {browserDestinations.length > 0 ? (
              <Text as="div" variant="caption" tone="muted" className="break-all" data-testid="browser-request-destination">
                For <span className="font-mono text-slate-700 dark:text-slate-200">{browserDestinations.join(", ")}</span>
                {browserRequest?.location === "device" && browserHost && " · This device"}
              </Text>
            ) : null}
            {browserReason ? (
              <Text as="div" variant="caption" tone="muted" data-testid="browser-request-reason">
                {browserReason}
              </Text>
            ) : null}
            {browserUnavailable ? (
              <Text as="div" variant="caption" tone="muted" data-testid="browser-request-unavailable">
                {browserUnavailable}
              </Text>
            ) : null}
            {parsed.context ? (
              <Text as="div" variant="mono" tone="muted" className="break-all">
                {parsed.context}
              </Text>
              ) : null}
              {parsed.input ? (
                parsed.input.options ? (
                  <>
                    <Button
                      ref={selectTriggerRef}
                      variant="outline"
                      size="sm"
                      radius="xl"
                      fullWidth
                      isDisabled={busyActionId !== null || parsed.input.options.length === 0}
                      aria-label={parsed.input.placeholder ?? "Select an option"}
                      aria-haspopup="listbox"
                      aria-expanded={selectOpen}
                      data-testid={parsed.input.testId ?? undefined}
                      onPress={() => setSelectOpen((open) => !open)}
                      className="justify-between bg-white shadow-none hover:bg-slate-50 data-[hovered]:bg-slate-50 dark:bg-slate-950 dark:hover:bg-slate-900 dark:data-[hovered]:bg-slate-900"
                    >
                      {(() => {
                        const selected =
                          inputValue.trim().length > 0
                            ? parsed.input.options.find((option) => option.value === inputValue.trim()) ?? null
                            : null;
                        const label = selected ? selected.label : parsed.input.placeholder ?? "Select an option";
                        const isPlaceholder = !selected;
                        return (
                          <>
                            <span
                              className={[
                                "min-w-0 flex-1 truncate text-left",
                                isPlaceholder ? "text-slate-400 dark:text-slate-500" : "",
                              ]
                                .filter(Boolean)
                                .join(" ")}
                            >
                              {label}
                            </span>
                            <NavArrowDown className="text-sm text-slate-400" aria-hidden="true" />
                          </>
                        );
                      })()}
                    </Button>
                    <StudioPopover
                      isNonModal
                      triggerRef={selectTriggerRef}
                      isOpen={selectOpen}
                      onOpenChange={setSelectOpen}
                      placement="bottom start"
                      offset={6}
                      className="min-w-[var(--trigger-width)] p-2"
                    >
                      <StudioListBox
                        aria-label={parsed.input.placeholder ?? "Select an option"}
                        selectionMode="single"
                        selectedKeys={inputValue.trim().length > 0 ? new Set([inputValue.trim()]) : new Set()}
                        className="space-y-1"
                      >
                        {parsed.input.options.map((option) => (
                          <StudioListBoxItem
                            key={option.value}
                            id={option.value}
                            textValue={option.label}
                            onAction={() => {
                              setInputValue(option.value);
                              setSelectOpen(false);
                            }}
                          >
                            <span
                              data-testid={
                                parsed.input?.testId ? `${parsed.input.testId}-option-${option.value}` : undefined
                              }
                            >
                              {option.label}
                            </span>
                          </StudioListBoxItem>
                        ))}
                      </StudioListBox>
                    </StudioPopover>
                  </>
                ) : (
                  <Input
                    value={inputValue}
                    onChange={(event) => setInputValue(event.currentTarget.value)}
                    placeholder={parsed.input.placeholder ?? undefined}
                  data-testid={parsed.input.testId ?? undefined}
                  size="sm"
                  radius="xl"
                />
              )
            ) : null}
          </div>
        ) : null
      }
      actions={actions}
    />
  );
}
