import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useState, type ReactNode } from "react";
import { StudioDialogBody, StudioDialogFooter } from "../../../components/aria/StudioDialogLayout";
import { Button } from "../../../components/Button";
import { Checkbox } from "../../../components/Checkbox";
import { Field } from "../../../components/Field";
import { DelayedOpeningStatus } from "../../../components/OpeningStatus";
import { Select } from "../../../components/Select";
import { Text } from "../../../components/Text";
import { spaceDisplayName } from "../../../projects/spaceName";
import {
  connectSpace,
  disconnectSpace,
  listSpaceConnections,
  type HomeAccount,
  type SpaceConnection,
} from "../../../services/runtimeController/home";
import { connectionNamesKey } from "./ConnectedSpaceName";

export type SpaceOption = { id: string; label: string };

// The same grant applies whether or not this space also hosts Home.
export function SpaceConnections({ account, source, spaces, busy, setSaving, children, defaultAction }: {
  children: ReactNode;
  defaultAction?: ReactNode;
  account: HomeAccount;
  source: SpaceOption;
  spaces: SpaceOption[];
  busy: boolean;
  setSaving: (saving: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const targetId = useId();
  const [connections, setConnections] = useState<SpaceConnection[] | null>();
  const [attempt, setAttempt] = useState(0);
  const [target, setTarget] = useState("");
  const [reviews, setReviews] = useState(false);
  useEffect(() => {
    let current = true;
    setConnections(undefined);
    void listSpaceConnections(account, source.id)
      .then(items => { if (current) setConnections(items); })
      .catch(() => { if (current) setConnections(null); });
    return () => { current = false; };
  }, [account, source.id, attempt]);

  const available = spaces.filter(space => space.id !== source.id &&
    !connections?.some(item => item.targetProjectId === space.id));
  const selected = connections && available.find(space => space.id === target);
  const change = async (remove?: SpaceConnection) => {
    if (busy || !connections) return;
    setSaving(true);
    try {
      if (remove) {
        await disconnectSpace(account, source.id, remove.id);
        setConnections(connections.filter(item => item.id !== remove.id));
      } else if (selected) {
        const grant = await connectSpace(account, source.id, selected.id, reviews);
        setConnections([...connections, grant]);
      }
    } catch {
      // The write may have succeeded. Refresh the list before allowing another.
      setConnections(null);
    } finally {
      void queryClient.resetQueries({ queryKey: connectionNamesKey(account.expectedUserId, source.id) });
      setTarget("");
      setReviews(false);
      setSaving(false);
    }
  };

  return <>
    <StudioDialogBody scrollable className="space-y-4">
      {children}
      {connections === undefined ? <DelayedOpeningStatus>Loading connections</DelayedOpeningStatus>
        : connections === null ? <div role="alert">
          <Text tone="danger">Couldn’t confirm which spaces are connected.</Text>
          <Button variant="ghost" preset="inline" onPress={() => setAttempt(n => n + 1)}>Refresh</Button>
        </div>
        : !connections.length && !available.length ? <Text as="p" variant="caption" tone="muted">
          You can connect another space once you own more than one.
        </Text> : <>
          <Text as="p" tone="muted" variant="body">
            In your one-on-one chats here, AI can read recent excerpts from connected spaces’ shared chats only.
          </Text>
          {connections.length > 0 && <ul aria-label="Connected spaces" className="space-y-2">
            {connections.map(item => {
              const label = spaces.find(space => space.id === item.targetProjectId)?.label ?? spaceDisplayName(item.targetName);
              return <li key={item.id} className="flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <Text as="p" className="break-words" variant="bodyStrong">{label}</Text>
                  <Text as="p" variant="caption" tone="muted">{item.includeReviews ? "Private chats and space reviews" : "Private chats only"}</Text>
                </div>
                <Button variant="ghost" preset="inline" tone="danger" isDisabled={busy}
                  aria-label={`Disconnect ${label}`} data-testid="space-disconnect" onPress={() => void change(item)}>Disconnect</Button>
              </li>;
            })}
          </ul>}
          {connections.length >= 8 ? <Text as="p" variant="caption" tone="muted">All eight connections are in use.</Text>
            : available.length > 0 && <div className="space-y-3">
              <Field label="Connect a space" htmlFor={targetId}>
                <Select id={targetId} value={target} disabled={busy} data-testid="space-target-select"
                  onChange={event => { setTarget(event.target.value); setReviews(false); }}>
                  <option value="">Choose a space</option>
                  {available.map(space => <option key={space.id} value={space.id}>{space.label}</option>)}
                </Select>
              </Field>
              {selected && <Checkbox isSelected={reviews} onChange={setReviews} isDisabled={busy} label="Include in space reviews"
                description="Allow scheduled reviews to read these excerpts. This won’t start a schedule." />}
            </div>}
        </>}
    </StudioDialogBody>
    {(selected || defaultAction) && <StudioDialogFooter padding="default" divider className="flex justify-end gap-2">
      {selected ? <>
        <Button variant="ghost" preset="form" isDisabled={busy}
          onPress={() => { setTarget(""); setReviews(false); }}>Cancel</Button>
        <Button variant="primary" preset="form" isDisabled={busy} data-testid="space-connect"
          onPress={() => void change()}>Connect space</Button>
      </> : defaultAction}
    </StudioDialogFooter>}
  </>;
}
