import { useContext } from "react";
import { Button } from "../../../../components/Button";
import { openExternalUrl } from "../../../../utils/openExternalUrl";
import { CredentialSetupContext } from "../credentialSetup";
import { GITHUB_CONNECTOR, SKILL_CONNECTORS, type ConnectorAuth, type SkillConnector } from "../connectors";
import { useDeviceAuthFlow, type DeviceAuthSession } from "./useDeviceAuthFlow";

type OAuth = Extract<ConnectorAuth, { kind: "oauth" }>;

// Only providers with controller-managed sign-in and a trusted login destination
// belong here. The plugin never receives an access token or a device session.
const providers = {
  github: {
    name: GITHUB_CONNECTOR.name,
    mark: GITHUB_CONNECTOR.mark,
    login: "https://github.com/login/device",
    access: "Review the access GitHub requests. Instafy saves this connection to your account.",
  },
} as const;

export function ConnectorOAuth({
  auth, session, error, disabled, begin, cancel, testId,
}: {
  auth: OAuth;
  session: DeviceAuthSession | null;
  error: string | null;
  disabled: boolean;
  begin: () => void;
  cancel: () => void;
  testId?: string;
}) {
  const { name, mark: Mark, login, access } = providers[auth.provider];
  if (session?.status === "completed") {
    return <p role="status" className="text-xs">{name} sign-in complete.</p>;
  }
  if (session?.status === "pending") {
    const valid = session.verificationUrl === login;
    return <div className="space-y-2 text-xs">
      {valid ? <p>Enter <code className="select-all font-semibold">{session.userCode}</code> on {name} to finish signing in.</p>
        : <p role="alert">Couldn’t verify the {name} login address. Cancel and try again.</p>}
      <div className="flex flex-wrap gap-2">
        {valid && <>
          <Button size="xs" radius="full" variant="primary" isDisabled={disabled}
            onPress={() => void openExternalUrl(login)}>Open login</Button>
          <Button size="xs" radius="full" variant="ghost" isDisabled={disabled}
            onPress={() => void navigator.clipboard?.writeText(session.userCode).catch(() => undefined)}>Copy code</Button>
        </>}
        <Button size="xs" radius="full" variant="outline" isDisabled={disabled} onPress={cancel}>Cancel login</Button>
      </div>
    </div>;
  }
  return <div className="space-y-2 text-xs">
    <p>{access}</p>
    {error && <p role="alert">{error}</p>}
    <Button size="xs" radius="full" variant="outline" className="gap-2" data-testid={testId}
      isDisabled={disabled} onPress={begin}>
      <Mark className="h-3.5 w-3.5" aria-hidden="true" />
      Connect {name}
    </Button>
  </div>;
}

// Signing into a controller service is independent of installing or running
// a pack. Neither the device code nor its approval is a conversation message.
function PluginSignIn({ auth }: { auth: OAuth }) {
  const flow = useDeviceAuthFlow();
  return <ConnectorOAuth auth={auth} session={flow.session} error={flow.error} disabled={flow.busy}
    begin={() => void flow.begin({ provider: auth.provider })} cancel={() => void flow.cancel()} />;
}

export function PluginOAuth({ connector }: { connector: SkillConnector }) {
  const host = useContext(CredentialSetupContext);
  if (!host?.userId || !host.projectId || !host.offer?.agent || connector.auth?.kind !== "oauth" ||
      !SKILL_CONNECTORS.includes(connector)) return null;
  return <PluginSignIn key={JSON.stringify([host.userId, host.projectId, host.offer.agent, connector.id])} auth={connector.auth} />;
}
