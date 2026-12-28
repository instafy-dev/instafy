import { Check, CubeScan, Eye, EyeClosed, Globe, NavArrowDown, Page, WebWindow, Xmark } from "iconoir-react";
import { MenuTrigger } from "react-aria-components";
import { Button, IconButton } from "../../../components/Button";
import { StudioMenu, StudioMenuItem, StudioMenuSeparator } from "../../../components/aria/StudioMenu";
import { FileViewLabel } from "../../../workspace/FileViewLabel";
import { StudioPopover } from "../../../components/aria/StudioPopover";
import type { ArtifactAwareness, ArtifactChoice } from "./composerArtifact";

const icons = { model: CubeScan, file: Page, browser: Globe, preview: WebWindow };
const names = { model: "3D model", file: "File", browser: "Browser", preview: "Site" };

export function ComposerArtifactPicker({ choices, selected, awareness, onChoose, compact = false }: {
  compact?: boolean;
  choices: ArtifactChoice[];
  selected?: ArtifactChoice;
  awareness: ArtifactAwareness | null;
  onChoose: (id: string | null) => void;
}) {
  if (!choices.length && !selected) return null;
  const automatic = awareness?.mode === "auto";
  const Icon = selected ? icons[selected.target.kind] : automatic ? Eye : EyeClosed;
  const historical = selected && "revision" in selected.target;
  const feature = selected && ("mapSelection" in selected.target ? "Use whole map"
    : "modelSelection" in selected.target ? "Use whole model" : null);
  const otherCount = awareness?.open.length ?? 0;
  const enabled = Boolean(awareness || selected);
  const label = selected?.label ?? (automatic ? `${otherCount} open` : "Choose context");
  const fileLabels = choices.filter(choice => "path" in choice.target).map(choice => choice.label);
  const current = [label, selected?.detail,
    selected && otherCount > 0 && `${otherCount} other ${otherCount === 1 ? "view" : "views"}`].filter(Boolean).join(" · ");
  const description = [automatic && "Automatic", selected && names[selected.target.kind], current].filter(Boolean).join(" · ");
  return <div className="chat-composer-context flex min-w-0 max-w-full items-center gap-0.5" data-testid="composer-artifact">
    <MenuTrigger>
      <Button preset={compact ? "toolbar" : "inline"} variant={automatic || !selected ? "ghost" : "secondary"}
        aria-label={enabled ? `Change context, ${description}` : description}
        className={compact ? "chat-composer-action" : "chat-composer-context-trigger min-w-0 max-w-full"} title={description}>
        <Icon aria-hidden="true" className={compact ? "size-5 shrink-0" : "size-4 shrink-0"} />
        <span className={compact ? "hidden max-w-32 truncate pe-1 text-xs @min-[34rem]/chat-composer:block" : "min-w-0 truncate"}>
          {selected && "path" in selected.target ? <FileViewLabel label={label} siblings={fileLabels} /> : label}
        </span>
        {/* Let short filenames share spare space with the part or map feature.
            Reserve room for the name and icons as longer labels truncate. */}
        {selected?.detail && <span className={feature ? "max-w-[max(46%,100%-6rem)] shrink-0 truncate text-xs" : "shrink-0 text-xs tabular-nums"}>
          {feature && <span aria-hidden="true">· </span>}{selected.detail}
        </span>}
        {!compact && <NavArrowDown className="size-3 shrink-0" aria-hidden="true" />}
      </Button>
      <StudioPopover placement="top start" layout="menu">
        <StudioMenu aria-label="Use as context" onAction={id => onChoose(id === "remove" ? null : String(id))}
          className="max-h-[45dvh] w-[min(19rem,78vw)] overflow-y-auto">
          <StudioMenuItem id="auto" textValue="Automatic">
            <Eye className="size-4 shrink-0" aria-hidden="true" />
            <span className="min-w-0 flex-1">
              <span className="block">Automatic</span>
              <span className="line-clamp-3 [overflow-wrap:anywhere] text-xs text-slate-500 dark:text-slate-400">{automatic ? current : "Follow the current view"}</span>
            </span>
            {automatic && <Check className="size-4 shrink-0" aria-label="Selected" />}
          </StudioMenuItem>
          {compact && enabled && <StudioMenuItem id="remove" textValue="Remove context">
            <EyeClosed className="size-4 shrink-0" aria-hidden="true" />
            <span className="min-w-0 flex-1">Remove context</span>
          </StudioMenuItem>}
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
                <span className="line-clamp-2 [overflow-wrap:anywhere]">{title}</span>
                {subtitle && <span className="block truncate text-xs text-slate-500 dark:text-slate-400">{subtitle}</span>}
              </span>
              {!automatic && !historical && !feature && selected?.id === id && <Check className="size-4 shrink-0" aria-label="Selected" />}
            </StudioMenuItem>;
          })}
        </StudioMenu>
      </StudioPopover>
    </MenuTrigger>
    {!compact && enabled && <IconButton size="sm" variant="ghost" aria-label="Remove context" onPress={() => onChoose(null)}>
      <Xmark className="size-4" aria-hidden="true" />
    </IconButton>}
  </div>;
}
