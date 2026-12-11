import { useContext, useId, useRef, type MouseEvent, type PointerEvent } from "react";
import { Button } from "../../../components/Button";
import { Surface } from "../../../components/Surface";
import { Text } from "../../../components/Text";
import type { ChatMessage } from "../types";
import { CHAT_BUBBLE_MAX_WIDTH } from "./chatBubbleWidth";
import type { ChoiceQuestion } from "./choiceQuestion";
import { ChoiceQuestionHostContext } from "./choiceQuestionHost";

/**
 * The question a reply ends with, with a button for each answer
 * (docs/Chat-Activity.md, "A question with buttons"). A press sends the words
 * on the button. Once the chat has moved on, the buttons switch off.
 *
 * The card brings its own width: a reply with no steps before it is a bubble
 * that hugs its content, and a container has no width of its own to hug.
 */
export function ChoiceQuestionCard({ reply, question }: { reply: ChatMessage; question: ChoiceQuestion }) {
  const host = useContext(ChoiceQuestionHostContext);
  const questionId = useId();
  const touched = useRef(false);
  const state = host?.states.get(reply.id);
  if (!host || !state) {
    return null;
  }
  // A long press on an answer is no long press on the message around it, whose
  // menu would open under the finger. Android also sends a `contextmenu` for
  // one. A mouse's right-click still opens the message's menu.
  const keepPressOnTheAnswers = {
    onPointerDownCapture: ({ pointerType }: PointerEvent) => {
      touched.current = pointerType === "touch" || pointerType === "pen";
    },
    onPointerDown: (event: PointerEvent) => event.stopPropagation(),
    onContextMenu: (event: MouseEvent) => {
      if (touched.current) {
        event.preventDefault();
        event.stopPropagation();
      }
    },
  };
  return (
    <Surface
      role="group"
      aria-labelledby={questionId}
      className={`@container w-[38rem] px-4 py-3.5 ${CHAT_BUBBLE_MAX_WIDTH.card}`}
      data-testid="choice-question"
    >
      <Text as="p" id={questionId} variant="bodyStrong" tone="primary" className="break-words">
        {question.question}
      </Text>
      <div
        className="mt-3 flex flex-col gap-2 @sm:flex-row @sm:flex-wrap"
        {...keepPressOnTheAnswers}
      >
        {question.options.map(({ label, recommended }) => {
          const picked = state.picked === label;
          // One answer stands out: the recommended one while the question is
          // open, then the one that was picked.
          const filled = state.open ? recommended : picked;
          return (
            <Button
              key={label}
              variant={filled ? "primary" : "outline"}
              size="md"
              radius="full"
              isDisabled={!state.open}
              aria-label={[label, recommended && "recommended", picked && "picked"].filter(Boolean).join(", ")}
              onPress={(event) => {
                void host.answer(reply, label);
                // The buttons switch off, which drops their focus. A finger
                // had none, and would get the keyboard over the chat.
                if (event.pointerType !== "touch") {
                  host.focusComposer();
                }
              }}
              className={[
                // A pill on one line, and corners clear of the words on more.
                "min-w-0 flex-wrap gap-y-0 !rounded-[22px]",
                // As large as an outlined one, so nothing moves on a press.
                filled ? "border border-transparent" : "",
                picked ? "!opacity-100" : "",
              ].join(" ")}
              data-testid="choice-question-option"
              data-picked={picked || undefined}
            >
              <span className="min-w-0 break-words">{label}</span>
              {recommended ? <span className="text-xs font-normal">Recommended</span> : null}
            </Button>
          );
        })}
      </div>
    </Surface>
  );
}
