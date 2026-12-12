// A server component: it renders the bare elements, with no wrapper and no import.
import { Editor } from "./editor.jsx";

export const dynamic = "force-dynamic";

export default function Page() {
  return (
    <main>
      <molat-toolbar link-popover="links" />
      <Editor />
      <molat-slash-menu surface="notes" />
    </main>
  );
}
