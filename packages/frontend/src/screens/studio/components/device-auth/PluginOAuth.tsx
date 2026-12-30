import { useContext } from "react";
import { CredentialSetupContext } from "../credentialSetup";
import { SKILL_CONNECTORS, type ConnectorAuth, type SkillConnector } from "../connectors";
import { ConnectorOAuth } from "./ConnectorOAuth";
import { useDeviceAuthFlow } from "./useDeviceAuthFlow";

type OAuth = Extract<ConnectorAuth, { kind: "oauth" }>;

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
