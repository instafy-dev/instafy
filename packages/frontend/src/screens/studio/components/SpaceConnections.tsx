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

export type SpaceOption = { id: string; label: string; name: string | null };

export function useConnectionTargets(account: HomeAccount, sourceId: string | undefined, spaces: SpaceOption[], attempt: number) {
  const [connections, setConnections] = useState<SpaceConnection[] | null>();
  useEffect(() => {
    let current = true;
    setConnections(undefined);
    if (!sourceId) return;
    void listSpaceConnections(account, sourceId)
      .then(items => { if (current && account.isCurrent()) setConnections(items); })
      .catch(() => { if (current && account.isCurrent()) setConnections(null); });
    return () => { current = false; };
  }, [account, sourceId, attempt]);

  const available = connections ? spaces.filter(space => space.id !== sourceId &&
    !connections.some(item => item.targetProjectId === space.id)) : [];
  return { connections, setConnections, available, full: !!connections && connections.length >= 8 };
}

export function SpaceTargetSelect({ available, value, busy, onChange, inline }: {
  available: SpaceOption[];
  value: string;
  busy: boolean;
  onChange: (id: string) => void;
  inline?: boolean;
}) {
  const id = useId();
  const change = inline && value !== "";
  return <Field label={change ? "Change space" : "Connect a space"} labelClassName={inline ? "sr-only" : undefined}
    className={change ? "shrink-0 pointer-coarse:-my-3" : undefined} htmlFor={id}>
    <Select id={id} value={value} disabled={busy} data-testid="space-target-select"
      actionLabel={change ? "Change" : undefined}
      onChange={event => onChange(event.target.value)}>
      {!change && <option value="">Choose a space</option>}
      {available.map(space => <option key={space.id} value={space.id}>{space.label}</option>)}
    </Select>
  </Field>;
}

// Home and ordinary spaces use the same directional grant.
export function SpaceConnections({ account, source, spaces, busy, setSaving, children }: {
  children: ReactNode;
  account: HomeAccount;
  source: SpaceOption;
  spaces: SpaceOption[];
  busy: boolean;
  setSaving: (saving: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const [attempt, setAttempt] = useState(0);
  const [target, setTarget] = useState("");
  const [reviews, setReviews] = useState(false);
  const { connections, setConnections, available, full } = useConnectionTargets(account, source.id, spaces, attempt);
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
                  <Text as="p" variant="caption" tone="muted">{item.includeReviews ? "Included in space reviews" : "Excluded from space reviews"}</Text>
                </div>
                <Button variant="ghost" preset="inline" tone="danger" isDisabled={busy}
                  aria-label={`Disconnect ${label}`} data-testid="space-disconnect" onPress={() => void change(item)}>Disconnect</Button>
              </li>;
            })}
          </ul>}
          {full ? <Text as="p" variant="caption" tone="muted">All eight connections are in use.</Text>
            : available.length > 0 && <div className="space-y-3">
              <SpaceTargetSelect available={available} value={target} busy={busy} onChange={id => { setTarget(id); setReviews(false); }} />
              {selected && <Checkbox isSelected={reviews} onChange={setReviews} isDisabled={busy} label="Include in space reviews"
                description="Allow scheduled reviews to read these excerpts. This won’t start a schedule." />}
            </div>}
        </>}
    </StudioDialogBody>
    {selected && <StudioDialogFooter padding="default" divider className="flex justify-end gap-2">
      <Button variant="ghost" preset="form" isDisabled={busy}
        onPress={() => { setTarget(""); setReviews(false); }}>Cancel</Button>
      <Button variant="primary" preset="form" isDisabled={busy} data-testid="space-connect"
        onPress={() => void change()}>Connect space</Button>
    </StudioDialogFooter>}
  </>;
}
