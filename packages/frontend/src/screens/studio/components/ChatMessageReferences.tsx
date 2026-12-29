import { NavArrowDown } from "iconoir-react";
import { useId, useState, type ReactNode } from "react";
import "./ChatMessageReferences.css";

const disclosureClass = "chat-reference-toggle flex min-h-11 min-w-11 items-center justify-center gap-1 rounded-md text-[13px] font-medium text-primary-700 hover:bg-primary-500/10 focus-visible:outline-2 focus-visible:outline-primary-600 dark:text-primary-200 dark:focus-visible:outline-primary-300";

/** Match only whole quote blocks. The parser drops trailing whitespace per line. */
function isSameQuote(lines: string[], expected?: string): boolean {
  if (!expected) return false;
  const source = expected.trimEnd().split(/\r?\n/);
  return source.length === lines.length && source.every((line, i) => line.trimEnd() === ("> " + lines[i]).trimEnd());
}

export function OwnMessageQuote({
  lines, repeatedQuote, selectedQuote, sourceButton, renderLine,
}: {
  lines: string[];
  repeatedQuote?: string;
  selectedQuote?: string;
  sourceButton: ReactNode;
  renderLine: (line: string, index: number) => ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);
  const contentId = useId();
  const byline = /^From @?[a-z0-9_-]+(?: · |$)/i.test(lines[0] ?? "");
  const repeated = byline && lines.length > 1 && isSameQuote(lines, repeatedQuote);
  const preview = selectedQuote ? lines.join(" ") : "";
  const passage = !repeated && (lines.length > 2 || preview.length > 120) && isSameQuote(lines, selectedQuote);
  const collapsed = !expanded && (repeated || passage);
  const caret = <NavArrowDown aria-hidden="true" className="size-3.5 shrink-0" />;

  return (
    <blockquote className="chat-own-quote flex max-w-[70ch] items-center gap-1 text-[13px] leading-[18px] text-slate-700 dark:text-slate-300"
      data-folded-reply={repeated && collapsed || undefined}>
      <div className="min-w-0 flex-1">
        {repeated ? (
          <button type="button" className={disclosureClass + " w-full text-start"} data-testid="chat-repeated-quote-toggle"
            aria-controls={contentId} aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
            <span className="me-auto min-w-0 font-semibold text-slate-700 [overflow-wrap:anywhere] dark:text-slate-300">{lines[0]}</span>
            <span className="shrink-0 select-none">{expanded ? "Hide quote" : "Show quote"}</span>
            {caret}
          </button>
        ) : null}
        <div id={contentId} hidden={collapsed}>
          {!collapsed && lines.map((line, index) => {
            if (repeated && index === 0) return null;
            return (
              <p key={index} className="whitespace-pre-wrap [overflow-wrap:anywhere]">
                {byline && index === 0 ? <strong className="font-semibold">{renderLine(line, index)}</strong>
                  : line ? renderLine(line, index) : "\u00a0"}
              </p>
            );
          })}
        </div>
        {passage ? (
          <button type="button" className={disclosureClass + " text-start"} data-testid="chat-selected-quote-toggle"
            aria-controls={contentId} aria-expanded={expanded}
            aria-label={expanded ? "Show less" : "Read full quote. " + preview.slice(0, 100)}
            onClick={() => setExpanded(!expanded)}>
            {expanded ? <span className="select-none">Show less</span> :
              <span className="line-clamp-2 min-w-0 font-normal text-slate-700 [overflow-wrap:anywhere] dark:text-slate-300">
                {preview}
              </span>}
            {caret}
          </button>
        ) : null}
      </div>
      {sourceButton}
    </blockquote>
  );
}

export function ChatReferenceGroup({ links, label, inline, punctuation }: {
  links: ReactNode[];
  label?: string;
  inline?: boolean;
  /** Inline groups keep trailing punctuation beside the last visible reference. */
  punctuation?: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const groupId = useId();
  const count = links.length - 1;
  const toggle = (
    <button type="button" className={disclosureClass} aria-expanded={expanded} aria-controls={groupId}
      aria-label={expanded ? "Show fewer references" : "Show " + count + " more " + (count === 1 ? "reference" : "references")}
      onClick={() => setExpanded(!expanded)}>
      {expanded ? "Show fewer" : "+" + count}
      <NavArrowDown aria-hidden="true" className="size-3.5 shrink-0" />
    </button>
  );
  if (inline) {
    const unit = "inline-flex max-w-full items-center align-middle";
    return (
      <span role="group" aria-label="Source chats" className="chat-inline-references whitespace-normal">
        <span className={unit}>{links[0]}{toggle}{!expanded && punctuation}</span>
        <span id={groupId} hidden={!expanded}>
          {expanded && links.slice(1).map((link, index) => (
            <span className={unit} key={index}>{link}{index === count - 1 && punctuation}</span>
          ))}
        </span>
      </span>
    );
  }
  return (
    <div role="group" aria-label={label || "Referenced chats"} data-testid="team-flow-inline-status"
      className="chat-own-references flex max-w-full flex-wrap items-center gap-x-3" data-open={expanded}>
      {label && !/^workstreams:$/i.test(label) ? <span>{label}</span> : null}
      {links[0]}
      {toggle}
      <div id={groupId} className="chat-reference-rest contents">{links.slice(1)}</div>
    </div>
  );
}
