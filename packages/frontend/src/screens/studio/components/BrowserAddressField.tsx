import { forwardRef, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ComboBox, ComboBoxStateContext, InputContext, PopoverContext, Text as AriaText, useContextProps } from "react-aria-components";
import { Globe, NavArrowRight, Xmark } from "iconoir-react";
import { Button, IconButton } from "../../../components/Button";
import { Input, type InputProps } from "../../../components/Input";
import { ControlTrigger } from "../../../components/ControlTrigger";
import { Text } from "../../../components/Text";
import { textTones } from "../../../styles/typography";
import { MobileFocusDialog } from "../../../components/aria/MobileFocusDialog";
import { useBreakpoint } from "../../../hooks/useBreakpoint";
import { StudioPopover } from "../../../components/aria/StudioPopover";
import { StudioListBox, StudioListBoxItem } from "../../../components/aria/StudioListBox";
import { BrowserToolsOverlayContext } from "./BrowserToolsPopover";
import { BrowserAddressMenuAnchorContext } from "./BrowserChromeShell";
import { useBrowserAddressHistory, type BrowserAddressHistoryEntry } from "./browserAddressHistory";
import { browserSessionPageIsPlaceholder } from "./browserSessionPages";

type BrowserAddressFieldProps = Pick<InputProps, "value" | "placeholder" | "disabled" | "onBlur"> & {
  testIdPrefix: string;
  errorId?: string;
  invalid?: boolean;
  /** Return false when navigation is rejected so the editor stays open. */
  onNavigate: (address: string) => boolean;
  errorMessage?: string | null;
  onValueChange: (value: string) => void;
  historyUserId?: string | null;
  currentPage?: { url: string; title?: string | null } | null;
};

// Let React Aria own combobox interactions while retaining the app's Input.
const AddressInput = forwardRef<HTMLInputElement, InputProps>(function AddressInput(props, ref) {
  const [inputProps, inputRef] = useContextProps(props, ref, InputContext);
  return <Input {...inputProps} ref={inputRef} />;
});

function AddressSiteIcon({ url }: { url: string }) {
  const menu = useContext(ComboBoxStateContext);
  // History contains validated HTTP(S) addresses. Contact only that site's
  // conventional icon path, without sharing the page path or a referrer.
  const src = `${new URL(url).origin}/favicon.ico`;
  const [loadedSrc, setLoadedSrc] = useState<string | null>(null);
  const loaded = loadedSrc === src;
  return <span aria-hidden="true" className="relative h-4 w-4 shrink-0">
    {!loaded && <Globe className={`h-4 w-4 ${textTones.subtle}`} />}
    {menu?.isOpen && <img src={src} alt="" loading="lazy" referrerPolicy="no-referrer"
      className={`absolute inset-0 h-4 w-4 object-contain ${loaded ? "" : "opacity-0"}`}
      onLoad={() => setLoadedSrc(src)} onError={() => setLoadedSrc(null)} />}
  </span>;
}

export const BrowserAddressField = forwardRef<HTMLInputElement, BrowserAddressFieldProps>(function BrowserAddressField({
  historyUserId, currentPage, onValueChange, onNavigate, value, disabled, onBlur, ...props
}, ref) {
  const { entries, clear } = useBrowserAddressHistory(historyUserId, currentPage);
  const [editing, setEditing] = useState(false);
  const desktop = useBreakpoint("sm", { freeze: editing });
  const originalValue = useRef("");
  const navigateSelection = useRef(false);
  const [pendingNavigation, setPendingNavigation] = useState<string | null>(null);
  const query = String(value ?? "").trim().toLocaleLowerCase();
  const suggestions = useMemo(() => entries.filter(entry =>
    !query || `${entry.title} ${entry.url}`.toLocaleLowerCase().includes(query),
  ).slice(0, 8), [entries, query]);
  const restoredAddress = currentPage
    ? browserSessionPageIsPlaceholder(currentPage) ? "" : currentPage.url
    : originalValue.current;

  useEffect(() => {
    if (!editing) return;
    if (disabled) onValueChange(restoredAddress);
    if (desktop || disabled) setEditing(false);
  }, [desktop, disabled, editing, restoredAddress, onValueChange]);

  const navigate = (address: string) => {
    if (!disabled && onNavigate(address)) setEditing(false);
  };
  const cancel = () => {
    onValueChange(restoredAddress);
    setEditing(false);
  };

  useEffect(() => {
    if (pendingNavigation === null) return;
    setPendingNavigation(null);
    // Navigation can blur the input. Commit the combobox selection first so
    // that blur cannot restore the previous address during selection.
    if (!disabled && onNavigate(pendingNavigation)) setEditing(false);
  }, [pendingNavigation, disabled, onNavigate]);

  const editor = (
    <ComboBox
      aria-label="Address"
      className="min-w-0 w-full"
      allowsCustomValue
      menuTrigger="focus"
      items={suggestions}
      inputValue={String(value ?? "")}
      onInputChange={onValueChange}
      onBlur={desktop ? onBlur : undefined}
      isDisabled={disabled}
      isInvalid={props.invalid}
      onSelectionChange={key => {
        const entry = suggestions.find(item => item.url === key);
        const shouldNavigate = navigateSelection.current;
        navigateSelection.current = false;
        if (!entry || disabled) return;
        onValueChange(entry.url);
        if (shouldNavigate) setPendingNavigation(entry.url);
      }}
    >
      <AddressControls {...props} ref={ref} disabled={disabled} entries={suggestions}
        clear={clear} navigateSelection={navigateSelection} mobile={!desktop}
        onCancel={cancel} onClear={() => onValueChange("")}
        onNavigate={() => navigate(String(value ?? ""))} />
    </ComboBox>
  );
  if (desktop) return editor;
  return <>
    <ControlTrigger slot={null} size="sm"
      className="min-h-8 max-[540px]:min-h-10"
      aria-label="Address" aria-haspopup="dialog" aria-expanded={editing}
      data-testid={`${props.testIdPrefix}-address-trigger`} isDisabled={disabled}
      onPress={() => { originalValue.current = String(value ?? ""); setEditing(true); }}>
      {/* A disabled field never offers to take an address. */}
      <span className="truncate">{value || props.placeholder || (disabled ? "" : "Enter an address")}</span>
    </ControlTrigger>
    {editing && editor}
  </>;
});

const AddressControls = forwardRef<HTMLInputElement, Pick<BrowserAddressFieldProps,
  "testIdPrefix" | "errorId" | "invalid" | "errorMessage" | "placeholder" | "disabled"> & {
  mobile: boolean;
  onCancel: () => void;
  onClear: () => void;
  onNavigate: () => void;
  entries: BrowserAddressHistoryEntry[];
  clear: () => void;
  navigateSelection: { current: boolean };
}>(function AddressControls({
  testIdPrefix, errorId, invalid, errorMessage, onNavigate, mobile, onCancel, onClear, entries, clear, navigateSelection, ...inputProps
}, ref) {
  const id = useId();
  const formRef = useRef<HTMLFormElement>(null);
  const clearHistoryRef = useRef<HTMLButtonElement>(null);
  // The click that focuses the field places a caret when it ends; like a
  // browser's address bar, that first click selects the whole address instead.
  const selectAllOnClickEnd = useRef(false);
  const focusInput = useCallback(() => formRef.current?.querySelector("input")?.focus(), []);
  const state = useContext(ComboBoxStateContext);
  // The phone dialog replaces the popover. Register the same interaction
  // boundary so combobox blur and screen-reader isolation include its controls.
  const [, dialogRef] = useContextProps({}, null, PopoverContext);
  const registerOverlay = useContext(BrowserToolsOverlayContext);
  const menuAnchor = useContext(BrowserAddressMenuAnchorContext);
  // Focus and submission can share a render. If blur beat the menu opening,
  // React Aria still has a queued open. Don't cover the newly loaded page.
  useLayoutEffect(() => {
    if (!mobile && state?.isOpen && !state.isFocused) state.close();
  }, [mobile, state]);
  const open = Boolean(state?.isOpen && state.isFocused && entries.length && !inputProps.disabled);
  const overlayOpen = Boolean(state && (mobile || open));
  useLayoutEffect(() => overlayOpen ? registerOverlay?.() : undefined, [overlayOpen, registerOverlay]);
  useEffect(() => {
    if (mobile || !open) return;
    const ownerWindow = formRef.current?.ownerDocument.defaultView;
    const onFooterKeyDown = (event: KeyboardEvent) => {
      if (event.target !== clearHistoryRef.current || event.isComposing || event.altKey || event.ctrlKey || event.metaKey ||
          (event.key !== "Tab" && event.key !== "Escape")) return;
      // React Aria restores portal focus on document capture. Handle this
      // footer first so reverse Tab returns to the field, rather than skipping
      // past it. Forward Tab uses the field's ordinary native focus order.
      if (event.key === "Escape" || event.shiftKey) event.preventDefault();
      event.stopPropagation();
      focusInput();
      if (event.key === "Escape" || !event.shiftKey) state?.close();
    };
    ownerWindow?.addEventListener("keydown", onFooterKeyDown, true);
    return () => ownerWindow?.removeEventListener("keydown", onFooterKeyDown, true);
  }, [focusInput, mobile, open, state]);

  const suggestions = <>
    <StudioListBox<BrowserAddressHistoryEntry> aria-label="Recent sites"
      onPointerDownCapture={() => { navigateSelection.current = true; }}
      onClickCapture={() => { navigateSelection.current = true; }}>
      {entry => <StudioListBoxItem id={entry.url} textValue={entry.url}
        className="min-h-11 @[28rem]/address-suggestions:pointer-fine:min-h-8 !justify-start gap-2 overflow-hidden">
        <AddressSiteIcon url={entry.url} />
        <div className="flex min-w-0 flex-1 flex-col @[28rem]/address-suggestions:flex-row @[28rem]/address-suggestions:items-baseline @[28rem]/address-suggestions:gap-2">
          <Text as={AriaText} slot="label" variant="bodyCompact" tone="inherit" className="min-w-0 truncate @[28rem]/address-suggestions:max-w-[60%] @[28rem]/address-suggestions:shrink-0">{entry.title || new URL(entry.url).hostname}</Text>
          <Text as={AriaText} slot="description" variant="caption" tone="muted" title={entry.url} className="min-w-0 truncate">{entry.url.replace(/^https?:\/\//, "")}</Text>
        </div>
      </StudioListBoxItem>}
    </StudioListBox>
    <div className="flex justify-end">
      <Button ref={clearHistoryRef} slot={null} preset="inline" variant="ghost"
        onPress={() => { navigateSelection.current = false; focusInput(); clear(); state?.close(); }}>
        Clear recent sites
      </Button>
    </div>
  </>;
  const menu = mobile ? <div className="@container/address-suggestions p-2">{suggestions}</div> : <StudioPopover isNonModal isOpen={open} placement="bottom start" offset={2}
    triggerRef={menuAnchor?.ref}
    crossOffset={menuAnchor ? 8 : 0}
    containerPadding={8}
    style={menuAnchor && menuAnchor.width > 0 ? { width: Math.max(0, menuAnchor.width - 16) } : undefined}
    className="@container/address-suggestions z-[90] w-[max(var(--trigger-width),18rem)] max-w-[calc(100vw-1rem)] p-1"
    data-browser-session-safe-zone="true">
    {suggestions}
  </StudioPopover>;

  // React Aria builds the option collection before mounting its state provider.
  // That pass needs the options, not a second native form or forwarded input ref.
  if (!state) return menu;

  const form = (
    <form ref={formRef} className="relative w-full min-w-0" data-testid={`${testIdPrefix}-address-form`}
      onSubmit={event => { event.preventDefault(); if (!mobile) state.close(); onNavigate(); }}>
      <label className="sr-only" htmlFor={id}>Address</label>
      <AddressInput
        {...inputProps}
        ref={ref}
        id={id}
        aria-label="Address"
        aria-describedby={mobile && errorMessage ? `${id}-error` : errorId}
        aria-invalid={invalid || undefined}
        autoCapitalize="none"
        autoComplete="off"
        spellCheck={false}
        type="text"
        inputMode="url"
        enterKeyHint="go"
        autoFocus={mobile}
        onPointerDown={event => {
          selectAllOnClickEnd.current = document.activeElement !== event.currentTarget;
        }}
        onFocus={event => event.currentTarget.select()}
        onMouseUp={event => {
          if (!selectAllOnClickEnd.current) return;
          selectAllOnClickEnd.current = false;
          const input = event.currentTarget;
          // A drag that chose part of the address keeps that choice.
          if (input.selectionStart === input.selectionEnd) {
            event.preventDefault();
            input.select();
          }
        }}
        size="xs"
        className={`h-8 min-w-0 px-3 aria-invalid:border-rose-400 aria-invalid:focus-visible:ring-rose-500/20 max-[540px]:h-10 pointer-coarse:h-11 ${mobile ? `!h-11 ${state.inputValue ? "!pr-24" : "!pr-12"}` : ""}`}
        data-testid={`${testIdPrefix}-address`}
        onKeyDownCapture={event => {
          navigateSelection.current = event.key === "Enter" && !event.nativeEvent.isComposing;
          if (!mobile && event.key === "Tab" && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey &&
              !event.nativeEvent.isComposing && open && clearHistoryRef.current) {
            // Combobox Tab normally commits/closes its list before the footer
            // action can receive focus. Keep selection and navigation separate.
            event.preventDefault();
            event.stopPropagation();
            clearHistoryRef.current.focus();
            return;
          }
          if (event.key === "Enter" && !event.nativeEvent.isComposing &&
              (!state?.isOpen || state.selectionManager.focusedKey == null)) {
            // A custom address must still submit when matching suggestions are
            // open. React Aria otherwise consumes Enter to commit the text.
            event.preventDefault();
            event.stopPropagation();
            event.currentTarget.form?.requestSubmit();
          }
        }}
      />
      {/* Enter goes, as in every browser's address bar. The phone's address
          editor keeps Clear and Go beside the field for touch. */}
      {mobile ? <span className="absolute inset-y-0 right-0 flex items-center">
        {state.inputValue && <IconButton slot={null} aria-label="Clear address" variant="ghost"
          className="h-11 w-11" preventFocusOnPress onPress={() => { onClear(); focusInput(); state.open(); }}>
          <Xmark aria-hidden="true" className="h-4 w-4" />
        </IconButton>}
        <IconButton
          slot={null}
          aria-label="Go"
          title="Go"
          data-testid={`${testIdPrefix}-go`}
          type="submit"
          size="xs"
          variant="ghost"
          className="!h-11 !w-11"
          isDisabled={inputProps.disabled}
        >
          <NavArrowRight aria-hidden="true" className="h-3.5 w-3.5" />
        </IconButton>
      </span> : null}
      {!mobile && menu}
    </form>
  );
  return mobile ? <MobileFocusDialog isOpen onOpenChange={open => { if (!open) onCancel(); }}
    dialogAriaLabel="Enter an address" dismissLabel="Back" header={form} dialogRef={dialogRef}
    data-testid={`${testIdPrefix}-address-editor`}>
    {errorMessage && <Text id={`${id}-error`} role="alert" variant="bodyCompact" tone="danger" className="px-4 py-2">{errorMessage}</Text>}
    {open && menu}
  </MobileFocusDialog> : form;
});
