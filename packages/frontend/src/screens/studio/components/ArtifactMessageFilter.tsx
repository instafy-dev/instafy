import { useEffect, useState } from "react";
import { CubeScan, Page, WebWindow } from "iconoir-react";
import { SegmentedControl } from "../../../components/SegmentedControl";
import type { ArtifactChoice } from "./composerArtifact";

// Follow the active resource while this chat is in focus mode. Never change
// the composer's target, remember a file in a URL or persist a second chat.
export function useArtifactMessageFilter(scope: string | null, selected?: ArtifactChoice) {
  const [focusedChat, setFocusedChat] = useState<string | null>(null);
  const choice = scope && selected?.target.kind !== "browser" ? selected : undefined;
  const active = choice && focusedChat === scope ? choice : undefined;
  useEffect(() => {
    if (!choice || focusedChat !== scope) setFocusedChat(null);
  }, [scope, choice, focusedChat]);
  return { choice, active, onChange: (focus: boolean) => setFocusedChat(focus && choice ? scope : null) };
}

export function ArtifactMessageFilter({ choice, active, onChange }: ReturnType<typeof useArtifactMessageFilter>) {
  if (!choice) return null;
  const { target, label } = choice;
  const Icon = target.kind === "model" ? CubeScan : target.kind === "preview" ? WebWindow : Page;
  const name = "path" in target ? target.path : label;
  return (
    <div className="chat-reading-inset shrink-0 py-2" data-testid="chat-artifact-filter">
      <div className="mx-auto max-w-4xl">
        <SegmentedControl<"all" | "related"> aria-label="Filter chat messages"
          value={active ? "related" : "all"} onChange={value => onChange(value === "related")}
          width="fit" className="max-w-full"
          options={[
            { value: "all", label: "All messages", testId: "chat-all-messages" },
            { value: "related", ariaLabel: `Messages related to ${name}`, testId: "chat-related-messages",
              label: <span className="flex min-w-0 items-center gap-1.5" title={`Messages related to ${name}`}>
                <Icon className="size-3.5 shrink-0" aria-hidden />
                <span className="max-w-56 truncate">{label}</span>
              </span> },
          ]} />
      </div>
    </div>
  );
}
