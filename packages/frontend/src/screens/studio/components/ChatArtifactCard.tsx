import type { ReactNode } from "react";
import { NavArrowRight } from "iconoir-react";
import { Surface } from "../../../components/Surface";

/** Standalone attachments share one footprint. Each keeps its own controls. */
export function ChatArtifactCard({ children, pressable, "data-testid": testId }: {
  children: ReactNode;
  pressable: boolean;
  "data-testid": string;
}) {
  return (
    <Surface
      radius="xl"
      shadow="none"
      data-testid={testId}
      data-pressable={pressable ? "true" : "false"}
      className={[
        "group relative w-[min(100%,20rem)] overflow-hidden text-sm transition-shadow duration-150",
        "has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-inset has-[:focus-visible]:ring-primary-500/70",
        pressable ? "hover:shadow-md" : "",
      ].join(" ")}
    >
      {children}
    </Surface>
  );
}

export function ChatArtifactChevron({ testId }: { testId?: string }) {
  return <NavArrowRight aria-hidden="true" data-testid={testId}
    className="ml-auto h-4 w-4 shrink-0 text-slate-400 transition-colors group-hover:text-slate-600 dark:text-slate-500 dark:group-hover:text-slate-300" />;
}

export const ARTIFACT_ICON = "size-4 shrink-0 text-slate-500 dark:text-slate-400";
export const ARTIFACT_TITLE = "min-w-0 text-left text-sm font-medium text-midnight dark:text-slate-50";

// Keep the same link treatment for models and text files inside a sentence.
export function fileReferenceClass(row: boolean, enabled: boolean) {
  return [
    "group/file-ref min-w-0 items-center overflow-hidden",
    enabled ? "cursor-pointer" : "cursor-default opacity-60",
    row ? `flex min-h-11 w-full gap-2 px-3 py-2 focus:outline-none ${ARTIFACT_TITLE}` : [
      "inline-flex max-w-[14rem] gap-1 rounded-[0.34rem] bg-primary-50/70 px-1.5 py-[0.08em] font-mono text-[0.92em] leading-[1.18] text-primary-700 ring-1 ring-inset ring-primary-200/80 shadow-[inset_0_-1px_0_rgba(0,122,204,0.08)] align-baseline sm:max-w-[24rem]",
      "dark:bg-primary-300/10 dark:text-primary-200 dark:ring-primary-300/20 dark:shadow-[inset_0_-1px_0_rgba(255,255,255,0.035)]",
      "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary-500",
      enabled ? "hover:bg-primary-100/80 hover:text-primary-800 dark:hover:bg-primary-300/15 dark:hover:text-primary-100" : "",
    ].join(" "),
  ].join(" ");
}
