// Importing this module registers the elements for writing. Slides, version history and the review of suggestions stay out,
// so a page without them has less to load, and the panel that edits charts comes with the first chart; `@molat/elements` registers all of them.
import { loadPanelWithFirstChart } from "./chart.ts";
import "./bubble-menu.ts";
import "./editor.ts";
import "./comment-panel.ts";
import "./comment-popover.ts";
import "./find-bar.ts";
import "./emoji-menu.ts";
import "./link-popover.ts";
import "./math-popover.ts";
import "./mention-menu.ts";
import "./sync-status.ts";
import "./slash-menu.ts";
import "./stream-status.ts";
import "./toolbar.ts";
import "./block-menu.ts";
import "./table-menu.ts";

// Most documents have no chart.
loadPanelWithFirstChart(() => import("./chart-panel.ts"));
