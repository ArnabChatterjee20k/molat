import { startStreamSession, type StreamSession } from "@molat/elements";
import type { Editor } from "@molat/engine";

// "Stream sample answer": a made-up model answer arrives in small pieces and joins the document block
// by block, after the caret's block. No network. Cancel (or Escape) removes it; one undo removes it too.
const sampleAnswer = [
  "## Sample answer",
  "",
  "Here is a short plan with **bold** words:",
  "",
  "- Gather notes",
  "  - From the team",
  "  - From last week",
  "- Write the draft",
  "",
  "1. Review",
  "2. Publish",
  "",
  "| Task | Owner |",
  "| --- | --- |",
  "| Draft | Ana |",
  "| Review | Ben |",
  "",
  "```ts",
  "const done = true;",
  "```",
  "",
  '![Hills at sunset](./hills.svg "The view from the office")',
  "",
  "That is all.",
  "",
].join("\n");

async function* fakeModelStream(text: string): AsyncGenerator<string> {
  for (let from = 0; from < text.length; from += 6) {
    await new Promise((resolve) => setTimeout(resolve, 40));
    yield text.slice(from, from + 6);
  }
}

/** Starts the answer after the caret in `editor`. Null when nothing can go there. */
export function streamSampleAnswer(editor: Editor): StreamSession | null {
  const started = startStreamSession({ controller: editor, schema: editor.schema.spec });
  if (!started.ok) return null;
  void started.value.consume(fakeModelStream(sampleAnswer));
  return started.value;
}
