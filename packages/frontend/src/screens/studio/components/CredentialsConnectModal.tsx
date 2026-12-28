import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type ChangeEvent,
  type CSSProperties,
  type RefObject,
} from "react";
import { NavArrowLeft } from "iconoir-react";
import { Button, IconButton } from "../../../components/Button";
import { Checkbox } from "../../../components/Checkbox";
import { Field } from "../../../components/Field";
import { Input } from "../../../components/Input";
import { InlineNotice } from "../../../components/InlineNotice";
import { Surface } from "../../../components/Surface";
import { Text } from "../../../components/Text";
import {
  StudioDialogBody,
  StudioDialogFooter,
  StudioDialogHeader,
} from "../../../components/aria/StudioDialogLayout";
import { StudioDialogModal } from "../../../components/aria/StudioModal";
import { MobileFocusDialog } from "../../../components/aria/MobileFocusDialog";
import { useBreakpoint } from "../../../hooks/useBreakpoint";
import type { TurnEngineAgentAiRequestFields } from "../../../features/frontendFeatureModule";
import type { OfferedTurnEngine } from "../../../features/useOfferedTurnEngines";
import type { DeviceAuthProvider } from "../../../sdk/instafy";
import { openExternalUrl } from "../../../utils/openExternalUrl";
import { CredentialsConnectionChoices, getCodexConnectionChoice } from "./CredentialsConnectionChoices";
import { ChatGptDeviceCodeDisabledNotice } from "./ChatGptDeviceCodeDisabledNotice";
import { ChatGptDeviceCodePrerequisite } from "./ChatGptDeviceCodePrerequisite";
import { ChatGptDeviceLoginCard } from "./device-auth/ChatGptDeviceLoginCard";
import { CodexAdvancedConnectionOptions } from "./CodexAdvancedConnectionOptions";
import {
  isLikelyDesktopDevice,
  shouldPromptForCodexAuthJsonUpload,
} from "./desktopCodexAuthJson";
import { isChatGptDeviceCodeLoginDisabledError } from "./device-auth/deviceAuthErrors";
import type { DeviceAuthSession } from "./device-auth/useDeviceAuthFlow";

export type CredentialsConnectModalStep =
  | "picker"
  | "codex"
  | "openai"
  | "deepseek"
  | "zai"
  | "gemini";
export type CredentialsConnectApiKeyProvider = "openai" | "deepseek" | "zai" | "gemini";

// Where each provider issues API keys — shown as a "Get a key" link so users
// don't have to hunt for the console.
const API_KEY_CONSOLE_URL: Record<CredentialsConnectApiKeyProvider, string> = {
  openai: "https://platform.openai.com/api-keys",
  deepseek: "https://platform.deepseek.com/api_keys",
  zai: "https://z.ai/manage-apikey/apikey-list",
  gemini: "https://aistudio.google.com/apikey",
};

function ApiKeyHelpLink({ provider }: { provider: CredentialsConnectApiKeyProvider }) {
  return (
    <Text
      as="a"
      variant="captionStrong"
      tone="accent"
      href={API_KEY_CONSOLE_URL[provider]}
      target="_blank"
      rel="noreferrer"
      onClick={(event) => {
        event.preventDefault();
        void openExternalUrl(event.currentTarget.href);
      }}
      className="underline-offset-2 hover:underline"
    >
      Get a key ↗
    </Text>
  );
}

/** Turn engines such as Claude Code, which a person can choose here in place of a connection. */
export type CredentialsConnectEngineChoices = {
  engines: readonly OfferedTurnEngine[];
  /** The agent that will use the one chosen. */
  agentName: string;
  resolveControllerUrl: () => Promise<string | null>;
  /** Makes it that agent's AI; resolves to whether it was saved, and says why not itself. */
  onChoose: (engineId: string, fields: TurnEngineAgentAiRequestFields) => Promise<boolean>;
};

export type CredentialsConnectModalProps = {
  /** Local browser onboarding keeps the account default and asks which agent to use. */
  forDevice?: boolean;
  engineChoices?: CredentialsConnectEngineChoices | null;
  canManageAiConnections: boolean;
  canUseDesktopConnect: boolean;
  desktopCodexAuthJsonStatus: InstafyDesktopCodexAuthJsonStatus | null;
  connectModalOpen: boolean;
  connectModalStep: CredentialsConnectModalStep;
  /**
   * The name of the ChatGPT sign-in Sign in again replaces. While it is set,
   * the ChatGPT step offers only the device sign-in, which the controller
   * turns into the replacement; Desktop's import and an auth.json upload,
   * which replace nothing, stay off that step.
   */
  signInAgainOf?: string | null;
  /**
   * The connection whose API key Replace swaps for a new one, and the name
   * the new one takes when none is typed (null: its provider's).
   */
  replacingKey?: { label: string; savedLabel: string | null } | null;
  firstChatGptDefault?: { selected: boolean; onChange: (selected: boolean) => void };
  hasCodexLogin?: boolean;
  connectPending: boolean;
  deviceAuthBusy: boolean;
  deviceAuthCompleting: boolean;
  apiKeyPendingProvider: CredentialsConnectApiKeyProvider | null;
  showAdvanced: boolean;
  labelDraft: string;
  openaiApiKeyDraft: string;
  openaiLabelDraft: string;
  deepseekApiKeyDraft: string;
  deepseekLabelDraft: string;
  zaiApiKeyDraft: string;
  zaiLabelDraft: string;
  geminiApiKeyDraft: string;
  deviceAuthError: string | null;
  deviceAuthProvider: DeviceAuthProvider | null;
  deviceAuthSession: DeviceAuthSession | null;
  fileInputRef: RefObject<HTMLInputElement | null>;
  onClose: () => void;
  onBack: () => void;
  onStepChange: (step: CredentialsConnectModalStep) => void;
  onShowAdvancedChange: (next: boolean) => void;
  onLabelDraftChange: (value: string) => void;
  onOpenaiApiKeyDraftChange: (value: string) => void;
  onOpenaiLabelDraftChange: (value: string) => void;
  onDeepseekApiKeyDraftChange: (value: string) => void;
  onDeepseekLabelDraftChange: (value: string) => void;
  onZaiApiKeyDraftChange: (value: string) => void;
  onZaiLabelDraftChange: (value: string) => void;
  onGeminiApiKeyDraftChange: (value: string) => void;
  onConnectCodex: () => void;
  canDevSeedCodex: boolean;
  onDevSeedCodex: () => void;
  onBeginDeviceAuth: (provider: "codex") => void;
  onCancelDeviceAuthSession: () => void;
  onTriggerUpload: () => void;
  onUploadFile: (event: ChangeEvent<HTMLInputElement>) => void;
  onConnectApiKey: (provider: CredentialsConnectApiKeyProvider) => Promise<boolean>;
};

const SAVED_WHERE = "Works in all your spaces.";

export function CredentialsConnectModal({
  forDevice = false,
  engineChoices = null,
  canManageAiConnections,
  canUseDesktopConnect,
  desktopCodexAuthJsonStatus,
  connectModalOpen,
  connectModalStep,
  signInAgainOf = null,
  replacingKey = null,
  firstChatGptDefault,
  hasCodexLogin = false,
  connectPending,
  deviceAuthBusy,
  deviceAuthCompleting,
  apiKeyPendingProvider,
  showAdvanced,
  labelDraft,
  openaiApiKeyDraft,
  openaiLabelDraft,
  deepseekApiKeyDraft,
  deepseekLabelDraft,
  zaiApiKeyDraft,
  zaiLabelDraft,
  geminiApiKeyDraft,
  deviceAuthError,
  deviceAuthProvider,
  deviceAuthSession,
  fileInputRef,
  onClose,
  onBack,
  onStepChange,
  onShowAdvancedChange,
  onLabelDraftChange,
  onOpenaiApiKeyDraftChange,
  onOpenaiLabelDraftChange,
  onDeepseekApiKeyDraftChange,
  onDeepseekLabelDraftChange,
  onZaiApiKeyDraftChange,
  onZaiLabelDraftChange,
  onGeminiApiKeyDraftChange,
  onConnectCodex,
  canDevSeedCodex,
  onDevSeedCodex,
  onBeginDeviceAuth,
  onCancelDeviceAuthSession,
  onTriggerUpload,
  onUploadFile,
  onConnectApiKey,
}: CredentialsConnectModalProps) {
  const isDesktop = useBreakpoint("sm", { freeze: connectModalOpen });
  const [showDesktopDeviceCodePrerequisite, setShowDesktopDeviceCodePrerequisite] =
    useState(false);
  const [engineBusy, setEngineBusy] = useState(false);
  const canMaskWithTextSecurity = useMemo(() => {
    if (typeof window === "undefined") {
      return false;
    }

    const style = window.document?.documentElement?.style;
    if (style && ("WebkitTextSecurity" in style || "webkitTextSecurity" in style)) {
      return true;
    }

    const cssSupports = (
      window as unknown as { CSS?: { supports?: (property: string, value: string) => boolean } }
    ).CSS?.supports;
    if (typeof cssSupports !== "function") {
      return false;
    }

    return cssSupports("-webkit-text-security", "disc");
  }, []);

  const apiKeyInputType = canMaskWithTextSecurity ? "text" : "password";
  const apiKeyInputStyle: CSSProperties | undefined = canMaskWithTextSecurity
    ? ({ WebkitTextSecurity: "disc" } as unknown as CSSProperties)
    : undefined;

  const shouldPromptForAuthJsonUpload = shouldPromptForCodexAuthJsonUpload(
    desktopCodexAuthJsonStatus,
  );
  const connectButtonLabel = shouldPromptForAuthJsonUpload
    ? "Import auth.json"
    : "Use local Codex login";
  const codexDeviceAuthSession = deviceAuthProvider === "codex" ? deviceAuthSession : null;
  // A failed poll also sets the flow error. The login card announces it beside Try again.
  const errorShownByCard =
    codexDeviceAuthSession?.status === "failed" && codexDeviceAuthSession.error === deviceAuthError;
  // OpenAI refused device-code login: the session's code can never be
  // approved, so the card explains how to turn it on instead of showing it.
  const codexDeviceCodeLoginDisabled =
    isChatGptDeviceCodeLoginDisabledError(codexDeviceAuthSession?.error) ||
    isChatGptDeviceCodeLoginDisabledError(deviceAuthError);
  // Sign in again offers only the device sign-in.
  const signingInAgain = signInAgainOf !== null;
  const apiKeyProvider = connectModalStep === "picker" || connectModalStep === "codex"
    ? null
    : connectModalStep;
  const dialogTitle = signingInAgain
    ? "Sign in again"
    : replacingKey
      ? "Replace API key"
      : forDevice ? "Connect your AI" : "Add AI connection";
  const dialogDescription = forDevice
    ? "Instafy saves the connection to your profile for local and hosted tasks. Next, choose which AI your agent uses. Your default stays the same."
    : SAVED_WHERE;
  // The browser on this device takes a connection only: no engine can use it.
  const offeredEngines = forDevice ? null : engineChoices;
  const offerDesktopConnect = canUseDesktopConnect && !signingInAgain;
  const allowAuthJsonImport = !signingInAgain && (canUseDesktopConnect || isLikelyDesktopDevice());
  const modalBusy =
    engineBusy || connectPending || deviceAuthBusy || deviceAuthCompleting || apiKeyPendingProvider !== null;
  const { title: codexChoiceTitle } = getCodexConnectionChoice({
    canUseDesktopConnect: offerDesktopConnect,
    desktopCodexAuthJsonStatus,
  });

  useEffect(() => {
    setShowDesktopDeviceCodePrerequisite(false);
  }, [connectModalOpen, connectModalStep]);

  const handleConnectApiKeyAndClose = async (provider: CredentialsConnectApiKeyProvider) => {
    if (modalBusy || !canManageAiConnections) return;
    const ok = await onConnectApiKey(provider);
    if (ok) {
      onClose();
    }
  };

  const handleNativeBack = useCallback(() => {
    if (modalBusy) {
      return;
    }
    if (connectModalStep === "picker") {
      onClose();
      return;
    }
    onBack();
  }, [connectModalStep, modalBusy, onBack, onClose]);

  const body = (
    <StudioDialogBody scrollable={isDesktop} className="space-y-3">
      {replacingKey && apiKeyProvider ? (
        <Text variant="caption" tone="muted" data-testid="credentials-replace-key-note">
          Paste a new key to replace {replacingKey.label}. It keeps{" "}
          {replacingKey.savedLabel ? "its name, " : ""}its agents and whether it is the default.
        </Text>
      ) : null}
      {connectModalStep === "picker" ? (
        <div className="space-y-2">
          <CredentialsConnectionChoices
            canUseDesktopConnect={canUseDesktopConnect}
            desktopCodexAuthJsonStatus={desktopCodexAuthJsonStatus}
            isDisabled={!canManageAiConnections || engineBusy}
            onChoose={onStepChange}
            first={offeredEngines?.engines.map(({ id, Choice }) => (
              <li key={id}>
                <Choice
                  agentName={offeredEngines.agentName}
                  isDisabled={!canManageAiConnections || modalBusy}
                  resolveControllerUrl={offeredEngines.resolveControllerUrl}
                  onBusyChange={setEngineBusy}
                  onReady={async (fields) => {
                    if (await offeredEngines.onChoose(id, fields)) onClose();
                  }}
                />
              </li>
            ))}
          />

          {!canManageAiConnections ? (
            <Text variant="caption" tone="muted" className="mt-2">
              Sign in and configure the runtime controller to add connections.
            </Text>
          ) : null}
        </div>
      ) : connectModalStep === "codex" ? (
        <div className="space-y-3" data-testid="credentials-codex-card">
          {deviceAuthError && !codexDeviceCodeLoginDisabled && !errorShownByCard ? (
            <InlineNotice tone="danger" role="alert">
              {deviceAuthError}
            </InlineNotice>
          ) : null}

          {firstChatGptDefault && !signingInAgain ? (
            <Checkbox
              label="Use ChatGPT as my default AI"
              description="New prompts in all your spaces use your plan."
              isSelected={firstChatGptDefault.selected}
              onChange={firstChatGptDefault.onChange}
              isDisabled={modalBusy || !canManageAiConnections || codexDeviceAuthSession?.status === "pending"}
              data-testid="credentials-default-first-chatgpt"
            />
          ) : null}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Text variant="bodyStrong" tone="secondary">
              {codexChoiceTitle}
            </Text>
            {offerDesktopConnect ? (
              <Button
                onPress={shouldPromptForAuthJsonUpload ? onTriggerUpload : onConnectCodex}
                isDisabled={
                  !canManageAiConnections ||
                  modalBusy ||
                  (deviceAuthSession !== null && !codexDeviceCodeLoginDisabled)
                }
                variant="outline"
                size="xs"
                radius="full"
                data-testid="credentials-connect-codex"
              >
                {connectPending ? "Connecting…" : connectButtonLabel}
              </Button>
            ) : null}
          </div>

          {signingInAgain ? (
            <Text variant="caption" tone="muted" data-testid="credentials-sign-in-again-note">
              Sign in to the same ChatGPT account to replace {signInAgainOf}. It keeps its name,
              its agents and whether it is the default. Another account is added as a new
              connection.
            </Text>
          ) : null}

          {codexDeviceCodeLoginDisabled ? (
            <ChatGptDeviceCodeDisabledNotice
              busy={modalBusy || !canManageAiConnections}
              onTryAgain={() => onBeginDeviceAuth("codex")}
              onBack={onCancelDeviceAuthSession}
              testId="credentials-chatgpt-device-code-disabled"
            />
          ) : codexDeviceAuthSession ? (
            <ChatGptDeviceLoginCard
              key={codexDeviceAuthSession.sessionId}
              session={codexDeviceAuthSession}
              busy={modalBusy}
              completing={deviceAuthCompleting}
              onCancel={onCancelDeviceAuthSession}
              onTryAgain={() => onBeginDeviceAuth("codex")}
            />
          ) : offerDesktopConnect ? (
            <Surface tone="muted" radius="xl" shadow="none" className="p-3">
              {desktopCodexAuthJsonStatus?.exists ? (
                <>
                  <Text variant="bodyStrong">
                    Desktop found your local Codex login.
                  </Text>
                  <Text variant="mono" tone="muted" className="mt-1">~/.codex/auth.json</Text>
                  <Text variant="caption" tone="muted" className="mt-1">
                    Use this login or import a different file below.
                  </Text>
                </>
              ) : shouldPromptForAuthJsonUpload ? (
                <>
                  <Text variant="bodyStrong">
                    No default Codex login found.
                  </Text>
                  <Text variant="caption" tone="muted" className="mt-1">
                    Desktop only checks ~/.codex/auth.json. If Codex uses your system keychain or
                    a custom CODEX_HOME, use browser login instead.
                  </Text>
                </>
              ) : (
                <>
                  <Text variant="bodyStrong">
                    Use your local Codex login.
                  </Text>
                  <Text variant="caption" tone="muted" className="mt-1">
                    Desktop will import ~/.codex/auth.json when you continue.
                  </Text>
                </>
              )}
            </Surface>
          ) : (
            <ChatGptDeviceCodePrerequisite
              busy={connectPending}
              containerTestId="credentials-chatgpt-device-prerequisite"
              continueTestId="credentials-connect-codex"
              disabled={!canManageAiConnections}
              helpTestId="credentials-chatgpt-device-code-help"
              onContinue={() => onBeginDeviceAuth("codex")}
            />
          )}

          {offerDesktopConnect && !codexDeviceAuthSession && !codexDeviceCodeLoginDisabled ? (
            <div className="space-y-2">
              <div className="flex justify-end">
                <Button
                  onPress={() =>
                    setShowDesktopDeviceCodePrerequisite((current) => !current)
                  }
                  variant="ghost"
                  size="xs"
                  radius="full"
                  aria-controls="credentials-chatgpt-device-prerequisite"
                  aria-expanded={showDesktopDeviceCodePrerequisite}
                  data-testid="credentials-connect-codex-browser-toggle"
                >
                  {showDesktopDeviceCodePrerequisite
                    ? "Hide browser login"
                    : "Use browser login instead"}
                </Button>
              </div>
              {showDesktopDeviceCodePrerequisite ? (
                <ChatGptDeviceCodePrerequisite
                  busy={connectPending}
                  containerId="credentials-chatgpt-device-prerequisite"
                  containerTestId="credentials-chatgpt-device-prerequisite"
                  continueTestId="credentials-connect-codex-browser"
                  disabled={!canManageAiConnections}
                  helpTestId="credentials-chatgpt-device-code-help"
                  onContinue={() => onBeginDeviceAuth("codex")}
                />
              ) : null}
            </div>
          ) : null}

          {/* A device sign-in takes no typed name: it is named by the controller. */}
          {signingInAgain ? null : (
            <CodexAdvancedConnectionOptions
              allowAuthJsonImport={allowAuthJsonImport}
              showImportLabel={hasCodexLogin}
              expanded={showAdvanced}
              label={labelDraft}
              onExpandedChange={onShowAdvancedChange}
              onLabelChange={onLabelDraftChange}
              onChooseAuthJson={offerDesktopConnect && shouldPromptForAuthJsonUpload ? undefined : onTriggerUpload}
              canDevSeed={canDevSeedCodex}
              busy={modalBusy || !canManageAiConnections || Boolean(codexDeviceAuthSession && !codexDeviceCodeLoginDisabled)}
              onDevSeed={onDevSeedCodex}
            />
          )}

          {allowAuthJsonImport ? (
            <input
              ref={fileInputRef}
              type="file"
              accept="application/json,.json"
              className="hidden"
              data-testid="credentials-codex-auth-json-input"
              onChange={(event) => onUploadFile(event)}
            />
          ) : null}
        </div>
      ) : connectModalStep === "openai" ? (
        <div className="space-y-3" data-testid="credentials-openai-card">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <Text variant="bodyStrong" tone="secondary">
                OpenAI API key
              </Text>
              <ApiKeyHelpLink provider="openai" />
            </div>
          </div>

          <div className="grid gap-2 md:grid-cols-2">
            <Field label="API key" htmlFor="credentials-openai-api-key">
              <Input
                id="credentials-openai-api-key"
                value={openaiApiKeyDraft}
                onChange={(event) => onOpenaiApiKeyDraftChange(event.target.value)}
                placeholder="Paste key"
                size="sm"
                radius="xl"
                type={apiKeyInputType}
                style={apiKeyInputStyle}
                autoComplete="off"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                data-lpignore="true"
                data-bwignore="true"
                data-1p-ignore="true"
                data-testid="credentials-openai-api-key-input"
                disabled={
                  !canManageAiConnections ||
                  connectPending ||
                  apiKeyPendingProvider !== null
                }
              />
            </Field>
            <Field label="Label (optional)" htmlFor="credentials-openai-label">
              <Input
                id="credentials-openai-label"
                value={openaiLabelDraft}
                onChange={(event) => onOpenaiLabelDraftChange(event.target.value)}
                placeholder={replacingKey?.savedLabel ?? "OpenAI"}
                size="sm"
                radius="xl"
                autoComplete="off"
                data-testid="credentials-openai-label-input"
                disabled={
                  !canManageAiConnections ||
                  connectPending ||
                  apiKeyPendingProvider !== null
                }
              />
            </Field>
          </div>

          <Text variant="caption" tone="muted">
            Note: hosted runs may send prompt context (including file snippets) to OpenAI.
          </Text>
        </div>
      ) : connectModalStep === "deepseek" ? (
        <div className="space-y-3" data-testid="credentials-deepseek-card">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <Text variant="bodyStrong" tone="secondary">
                DeepSeek API key
              </Text>
              <ApiKeyHelpLink provider="deepseek" />
            </div>
          </div>

          <div className="grid gap-2 md:grid-cols-2">
            <Field label="API key" htmlFor="credentials-deepseek-api-key">
              <Input
                id="credentials-deepseek-api-key"
                value={deepseekApiKeyDraft}
                onChange={(event) => onDeepseekApiKeyDraftChange(event.target.value)}
                placeholder="Paste key"
                size="sm"
                radius="xl"
                type={apiKeyInputType}
                style={apiKeyInputStyle}
                autoComplete="off"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                data-lpignore="true"
                data-bwignore="true"
                data-1p-ignore="true"
                data-testid="credentials-deepseek-api-key-input"
                disabled={!canManageAiConnections || connectPending || apiKeyPendingProvider !== null}
              />
            </Field>
            <Field label="Label (optional)" htmlFor="credentials-deepseek-label">
              <Input
                id="credentials-deepseek-label"
                value={deepseekLabelDraft}
                onChange={(event) => onDeepseekLabelDraftChange(event.target.value)}
                placeholder={replacingKey?.savedLabel ?? "DeepSeek"}
                size="sm"
                radius="xl"
                autoComplete="off"
                data-testid="credentials-deepseek-label-input"
                disabled={!canManageAiConnections || connectPending || apiKeyPendingProvider !== null}
              />
            </Field>
          </div>

          <Text variant="caption" tone="muted">
            Note: hosted runs may send prompt context (including file snippets) to DeepSeek.
          </Text>
        </div>
      ) : connectModalStep === "zai" ? (
        <div className="space-y-3" data-testid="credentials-zai-card">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <Text variant="bodyStrong" tone="secondary">
                z.ai API key
              </Text>
              <ApiKeyHelpLink provider="zai" />
            </div>
          </div>

          <div className="grid gap-2 md:grid-cols-2">
            <Field label="API key" htmlFor="credentials-zai-api-key">
              <Input
                id="credentials-zai-api-key"
                value={zaiApiKeyDraft}
                onChange={(event) => onZaiApiKeyDraftChange(event.target.value)}
                placeholder="Paste key"
                size="sm"
                radius="xl"
                type={apiKeyInputType}
                style={apiKeyInputStyle}
                autoComplete="off"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                data-lpignore="true"
                data-bwignore="true"
                data-1p-ignore="true"
                data-testid="credentials-zai-api-key-input"
                disabled={!canManageAiConnections || connectPending || apiKeyPendingProvider !== null}
              />
            </Field>
            <Field label="Label (optional)" htmlFor="credentials-zai-label">
              <Input
                id="credentials-zai-label"
                value={zaiLabelDraft}
                onChange={(event) => onZaiLabelDraftChange(event.target.value)}
                placeholder={replacingKey?.savedLabel ?? "z.ai"}
                size="sm"
                radius="xl"
                autoComplete="off"
                data-testid="credentials-zai-label-input"
                disabled={!canManageAiConnections || connectPending || apiKeyPendingProvider !== null}
              />
            </Field>
          </div>

          <Text variant="caption" tone="muted">
            Note: hosted runs may send prompt context (including file snippets) to z.ai.
          </Text>
        </div>
      ) : connectModalStep === "gemini" ? (
        <div className="space-y-3" data-testid="credentials-gemini-card">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Text variant="bodyStrong" tone="secondary">
              Gemini API key
            </Text>
            <ApiKeyHelpLink provider="gemini" />
          </div>

          <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
            <Field label="API key" htmlFor="credentials-gemini-api-key" className="flex-1">
              <Input
                id="credentials-gemini-api-key"
                value={geminiApiKeyDraft}
                onChange={(event) => onGeminiApiKeyDraftChange(event.target.value)}
                placeholder="Paste key"
                size="sm"
                radius="xl"
                type={apiKeyInputType}
                style={apiKeyInputStyle}
                autoComplete="off"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                data-lpignore="true"
                data-bwignore="true"
                data-1p-ignore="true"
                data-testid="credentials-gemini-api-key-input"
                disabled={
                  !canManageAiConnections ||
                  connectPending ||
                  apiKeyPendingProvider !== null
                }
                className="min-w-0"
              />
            </Field>
          </div>
        </div>
      ) : null}
    </StudioDialogBody>
  );

  const apiKeyDrafts = {
    openai: openaiApiKeyDraft,
    deepseek: deepseekApiKeyDraft,
    zai: zaiApiKeyDraft,
    gemini: geminiApiKeyDraft,
  };
  const footer = apiKeyProvider ? (
    <StudioDialogFooter padding="default" divider className="flex justify-end">
      <Button
        onPress={() => void handleConnectApiKeyAndClose(apiKeyProvider)}
        isPending={apiKeyPendingProvider === apiKeyProvider}
        isDisabled={
          !canManageAiConnections ||
          connectPending || deviceAuthBusy || deviceAuthCompleting ||
          (apiKeyPendingProvider !== null && apiKeyPendingProvider !== apiKeyProvider) ||
          !apiKeyDrafts[apiKeyProvider].trim()
        }
        variant="primary"
        elevation="none"
        size="md"
        radius="xl"
        data-testid={`credentials-${apiKeyProvider}-connect`}
      >
        {apiKeyProvider === "gemini" ? "Connect" : "Connect & test"}
      </Button>
    </StudioDialogFooter>
  ) : null;

  if (!isDesktop) {
    return (
      <MobileFocusDialog
        isOpen={connectModalOpen}
        onOpenChange={(open) => { if (!open) handleNativeBack(); }}
        closeDisabled={modalBusy}
        dismissLabel={connectModalStep === "picker" ? "Close" : "Back"}
        dialogAriaLabel={dialogTitle}
        gutter="responsive"
        footer={footer}
        data-testid="credentials-connect-modal"
        header={<>
          <Text as="h2" variant="subtitle" tone="primary">{dialogTitle}</Text>
          <Text variant="caption" tone="muted">{dialogDescription}</Text>
        </>}
      >
        {body}
      </MobileFocusDialog>
    );
  }

  return (
    <StudioDialogModal
      isOpen={connectModalOpen}
      onNativeBack={handleNativeBack}
      onOpenChange={(open) => {
        if (!open && !modalBusy) {
          onClose();
        }
      }}
      isDismissable={!modalBusy}
      isKeyboardDismissDisabled={modalBusy}
      dialogAriaLabel={dialogTitle}
      data-testid="credentials-connect-modal"
      layout="editor"
      gutter="responsive"
    >
      <StudioDialogHeader
        title={dialogTitle}
        description={dialogDescription}
        leading={
          connectModalStep === "picker" ? null : (
            <IconButton
              variant="ghost"
              size="sm"
              aria-label="Back"
              onPress={onBack}
              isDisabled={modalBusy}
            >
              <NavArrowLeft className="h-4 w-4" aria-hidden="true" />
            </IconButton>
          )
        }
        onClose={onClose}
        closeButtonDisabled={modalBusy}
        closeLabel="Close"
      />

      {body}
      {footer}
    </StudioDialogModal>
  );
}
