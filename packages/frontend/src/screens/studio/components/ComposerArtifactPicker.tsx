import { Check, CubeScan, Eye, Globe, NavArrowDown, Page, WebWindow, Xmark } from "iconoir-react";
import { MenuTrigger } from "react-aria-components";
import { Button, IconButton } from "../../../components/Button";
import { StudioMenu, StudioMenuItem, StudioMenuSeparator } from "../../../components/aria/StudioMenu";
import { StudioPopover } from "../../../components/aria/StudioPopover";
import type { ArtifactAwareness, ArtifactChoice } from "./composerArtifact";

const icons = { model: CubeScan, file: Page, browser: Globe, preview: WebWindow };
const names = { model: "3D model", file: "File", browser: "Browser", preview: "Site" };

export function ComposerArtifactPicker({ choices, selected, awareness, onChoose }: {
  choices: ArtifactChoice[];
  selected?: ArtifactChoice;
  awareness: ArtifactAwareness | null;
  onChoose: (id: string | null) => void;
}) {
  if (!choices.length && !selected) return null;
  const Icon = selected && icons[selected.target.kind];
  const automatic = awareness?.mode === "auto";
  const historical = selected && "revision" in selected.target;
  const feature = selected && ("mapSelection" in selected.target ? "Use whole map"
    : "modelSelection" in selected.target ? "Use whole model" : null);
  const otherCount = awareness?.open.length ?? 0;
  const enabled = Boolean(awareness || selected);
  const label = selected?.label ?? (automatic ? `${otherCount} open` : "Choose context");
  const description = [automatic && "Automatic", selected && names[selected.target.kind], label, selected?.detail,
    selected && otherCount > 0 && `${otherCount} other ${otherCount === 1 ? "view" : "views"}`].filter(Boolean).join(" · ");
  return <div className="flex min-w-0 max-w-full items-center gap-0.5" data-testid="composer-artifact">
    <MenuTrigger>
      <Button size="sm" variant={automatic || !selected ? "ghost" : "secondary"} elevation="none"
        aria-label={enabled ? `Change context, ${description}` : description}
        className="min-w-0 max-w-full" title={description}>
        {automatic && <span className="shrink-0 text-xs opacity-75">Auto</span>}
        {Icon && <Icon aria-hidden="true" className="size-4 shrink-0" />}
        <span className="truncate">{label}</span>
        {selected?.detail && <span className={feature ? "max-w-[46%] shrink-0 truncate text-xs" : "shrink-0 text-xs tabular-nums"}>
          {feature && <span aria-hidden="true">· </span>}{selected.detail}
        </span>}
        {selected && otherCount > 0 && <span className="shrink-0 text-xs tabular-nums opacity-75">+{otherCount}</span>}
        <NavArrowDown className="size-3 shrink-0" aria-hidden="true" />
      </Button>
      <StudioPopover placement="top start" layout="menu">
        <StudioMenu aria-label="Use as context" onAction={id => onChoose(String(id))}
          className="max-h-[45dvh] w-[min(19rem,78vw)] overflow-y-auto">
          <StudioMenuItem id="auto" textValue="Automatic">
            <Eye className="size-4 shrink-0" aria-hidden="true" />
            <span className="min-w-0 flex-1">
              <span className="block">Automatic</span>
              <span className="block text-xs text-slate-500 dark:text-slate-400">Follow the current view</span>
            </span>
            {automatic && <Check className="size-4 shrink-0" aria-label="Selected" />}
          </StudioMenuItem>
          {choices.length > 0 && <StudioMenuSeparator />}
          {choices.map(({ id, target, label, detail }) => {
            const ItemIcon = icons[target.kind];
            const folder = "path" in target ? target.path.slice(0, target.path.lastIndexOf("/") + 1) : "";
            const title = "path" in target ? target.path.slice(folder.length) : label;
            const subtitle = [historical && selected.id === id && "Use current version", feature && selected.id === id && feature,
              !(feature && selected.id === id) && names[target.kind] !== title && names[target.kind], detail, folder].filter(Boolean).join(" · ");
            return <StudioMenuItem key={id} id={id} textValue={label}>
              <ItemIcon className="size-4 shrink-0" aria-hidden="true" />
              <span className="min-w-0 flex-1">
                <span className="block truncate">{title}</span>
                {subtitle && <span className="block truncate text-xs text-slate-500 dark:text-slate-400">{subtitle}</span>}
              </span>
              {!automatic && !historical && !feature && selected?.id === id && <Check className="size-4 shrink-0" aria-label="Selected" />}
            </StudioMenuItem>;
          })}
        </StudioMenu>
      </StudioPopover>
    </MenuTrigger>
    {enabled && <IconButton size="sm" variant="ghost" aria-label="Remove context" onPress={() => onChoose(null)}>
      <Xmark className="size-4" aria-hidden="true" />
    </IconButton>}
  </div>;
}
