import { useEffect, useId, useRef, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { Button } from "../../../components/Button";
import { Field } from "../../../components/Field";
import { Input } from "../../../components/Input";
import { Text } from "../../../components/Text";
import { controllerClient, type ControllerAutomationConnectionOffer } from "../../../sdk/instafy";
import { isUUID } from "../../../utils/uuid";

export function AutomationConnectionOffer({
  automationId, disabled, onAccept,
}: {
  automationId: string;
  disabled: boolean;
  onAccept: (offer: ControllerAutomationConnectionOffer) => void;
}) {
  const inputId = useId();
  const [open, setOpen] = useState(false);
  const [input, setInput] = useState("");
  const [expired, setExpired] = useState(false);
  const submitted = useRef(false);
  const offerId = input.trim().toLowerCase();
  const preview = useMutation({
    mutationFn: (id: string | null) => id === null
      ? controllerClient.automations.getPendingOffer({ automationId })
      : controllerClient.automations.previewOffer({ automationId, offerId: id }),
    retry: false,
    gcTime: 0,
    networkMode: "always",
  });
  // Only an empty lookup or an older controller should lead to manual entry.
  const lookup = preview.variables === null;
  const manual = !lookup || (preview.isSuccess && preview.data === null);
  const offer = lookup || preview.data?.id === offerId ? preview.data : null;
  const tooLate = offer && (expired || Date.now() >= Date.parse(offer.expiresAt));
  useEffect(() => {
    if (!offer || tooLate) return;
    const remaining = Date.parse(offer.expiresAt) - Date.now();
    const timeout = window.setTimeout(() => setExpired(true), Math.max(0, remaining));
    return () => window.clearTimeout(timeout);
  }, [offer, tooLate]);

  function reset(value: string) {
    setInput(value);
    preview.reset();
    setExpired(false);
  }

  function review() {
    reset("");
    preview.mutate(null);
  }

  function accept() {
    if (!offer || disabled || submitted.current) return;
    // Timers can be suspended while the tab is in the background.
    if (Date.now() >= Date.parse(offer.expiresAt)) {
      setExpired(true);
      return;
    }
    submitted.current = true;
    onAccept(offer);
  }

  return (
    <div className="space-y-2">
      <Button
        variant="text"
        size="sm"
        aria-expanded={open}
        isDisabled={disabled}
        onPress={() => {
          if (open) reset("");
          else review();
          setOpen(!open);
        }}
        data-testid="automation-offer-open"
      >
        Review repository connection
      </Button>
      {open ? (
        <div className="space-y-3">
          {lookup && preview.isPending ? <Text role="status">Checking for a verified connection…</Text> : null}
          {lookup && manual ? <Text role="status">We couldn’t find a single verified offer. Check again or enter the offer ID from your setup.</Text> : null}
          {manual ? (
            <Field label="Offer ID" htmlFor={inputId} hint="Use the ID from your trusted setup. Never enter a token or password.">
              <Input
                id={inputId}
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                value={input}
                disabled={disabled || preview.isPending}
                onChange={(event) => reset(event.target.value)}
                data-testid="automation-offer-input"
              />
            </Field>
          ) : null}
          {manual && !offer ? (
            <Button
              variant="outline"
              size="sm"
              isDisabled={disabled || preview.isPending || !isUUID(offerId)}
              onPress={() => preview.mutate(offerId)}
              data-testid="automation-offer-preview"
            >
              {preview.isPending ? "Checking…" : "Preview connection"}
            </Button>
          ) : null}
          {preview.isError ? (
            <Text role="alert" tone="danger">
              {lookup ? "Couldn’t check for a verified connection." : "Offer unavailable. Check the ID and expiration."}
            </Text>
          ) : null}
          {tooLate ? (
            <Text role="alert" tone="danger">This offer has expired. A new offer is required.</Text>
          ) : offer ? (
            <div className="space-y-2 break-words" data-testid="automation-offer-details">
              <Text variant="bodyStrong" tone="primary">GitHub repository {offer.repositoryId}</Text>
              <Text>App {offer.appId} · Installation {offer.installationId} · Account {offer.accountId}</Text>
              <Text variant="caption" tone="muted">
                Verified <time dateTime={offer.verifiedAt}>{new Date(offer.verifiedAt).toLocaleString()}</time>
                {" · "}Expires <time data-expiry dateTime={offer.expiresAt}>{new Date(offer.expiresAt).toLocaleString()}</time>
              </Text>
              <Text>
                Read repository metadata only. This gives no access to code, issue events or pull requests.
                Access takes effect immediately, even if you cancel your edits. The automation stays paused.
              </Text>
              <Button variant="primary" size="sm" isDisabled={disabled} onPress={accept} data-testid="automation-offer-accept">
                Allow metadata access
              </Button>
            </div>
          ) : null}
          {lookup && !preview.isPending && (!offer || tooLate) ? (
            <Button variant="text" size="sm" isDisabled={disabled} onPress={review} data-testid="automation-offer-refresh">
              Check again
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
