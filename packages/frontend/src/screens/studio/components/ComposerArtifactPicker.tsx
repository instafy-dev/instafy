import { Check, CubeScan, Globe, NavArrowDown, Page, WebWindow, Xmark } from "iconoir-react";
import { MenuTrigger } from "react-aria-components";
import { Button, IconButton } from "../../../components/Button";
import { StudioMenu, StudioMenuItem } from "../../../components/aria/StudioMenu";
import { StudioPopover } from "../../../components/aria/StudioPopover";
import type { ArtifactChoice } from "./composerArtifact";

const icons = { model: CubeScan, file: Page, browser: Globe, preview: WebWindow };
const names = { model: "3D model", file: "File", browser: "Browser", preview: "Site" };

export function ComposerArtifactPicker({ choices, selected, onChoose }: {
  choices: ArtifactChoice[];
  selected?: ArtifactChoice;
  onChoose: (id: string | null) => void;
}) {
  if (!choices.length) return null;
  const Icon = selected && icons[selected.target.kind];
  const description = selected
    ? [names[selected.target.kind], selected.label, selected.detail].filter(Boolean).join(" · ")
    : "Choose context";
  return <div className="flex min-w-0 max-w-full items-center gap-0.5" data-testid="composer-artifact">
    <MenuTrigger>
      <Button size="sm" variant={selected ? "secondary" : "ghost"} elevation="none"
        aria-label={selected ? `Change context, ${description}` : description}
        className="min-w-0 max-w-full" title={description}>
        {Icon && <Icon aria-hidden="true" className="size-4 shrink-0" />}
        <span className="truncate">{selected?.label ?? description}</span>
        {selected?.detail && <span className="shrink-0 text-xs tabular-nums">{selected.detail}</span>}
        <NavArrowDown className="size-3 shrink-0" aria-hidden="true" />
      </Button>
      <StudioPopover placement="top start" layout="menu">
        <StudioMenu aria-label="Use as context" onAction={id => onChoose(String(id))}
          className="max-h-[45dvh] w-[min(19rem,78vw)] overflow-y-auto">
          {choices.map(({ id, target, label, detail }) => {
            const ItemIcon = icons[target.kind];
            const folder = "path" in target ? target.path.slice(0, target.path.lastIndexOf("/") + 1) : "";
            const title = "path" in target ? target.path.slice(folder.length) : label;
            const subtitle = [names[target.kind] !== title && names[target.kind], detail, folder].filter(Boolean).join(" · ");
            return <StudioMenuItem key={id} id={id} textValue={label}>
              <ItemIcon className="size-4 shrink-0" aria-hidden="true" />
              <span className="min-w-0 flex-1">
                <span className="block truncate">{title}</span>
                {subtitle && <span className="block truncate text-xs text-slate-500 dark:text-slate-400">{subtitle}</span>}
              </span>
              {selected?.id === id && <Check className="size-4 shrink-0" aria-label="Selected" />}
            </StudioMenuItem>;
          })}
        </StudioMenu>
      </StudioPopover>
    </MenuTrigger>
    {selected && <IconButton size="sm" variant="ghost" aria-label="Remove context" onPress={() => onChoose(null)}>
      <Xmark className="size-4" aria-hidden="true" />
    </IconButton>}
  </div>;
}
