import { $createLineBreakNode, $createParagraphNode, $createTextNode, $getRoot } from "lexical";
import { parseAssistantMentions } from "../assistantMentionUI";
import { $createAssistantMentionNode } from "./AssistantMentionNode";

/** Initialize plain drafts identically in ChatInput and queue recovery checks. */
export function $applyChatInputText(text: string) {
  const root = $getRoot();
  root.clear();
  // Lexical joins adjacent paragraphs with two newlines. A draft must
  // round-trip exactly, including quoted code and intentional blank lines.
  const paragraph = $createParagraphNode();
  for (const [index, line] of text.split(/\n/).entries()) {
    if (index) paragraph.append($createLineBreakNode());
    for (const chunk of parseAssistantMentions(line)) {
      if (chunk.type === "text") {
        if (chunk.value.length > 0) paragraph.append($createTextNode(chunk.value));
      } else {
        paragraph.append($createAssistantMentionNode(chunk.value));
      }
    }
  }
  root.append(paragraph);
}
