// A server component: it imports the adapter and renders it during server rendering.
import { MolatEditor, MolatSlashMenu, MolatToolbar } from "@molat/react";

export const dynamic = "force-dynamic";

export default function Page() {
  return (
    <main>
      <MolatToolbar controller={null} link-popover="links" />
      <MolatEditor controller={null} id="notes" aria-label="Notes" />
      <MolatSlashMenu controller={null} surface="notes" />
    </main>
  );
}
