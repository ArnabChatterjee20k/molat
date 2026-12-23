// What each Molat element takes as properties and fires as events, for the framework typings
// beside this file. Types only: nothing here runs.
import type { CommentStore } from "@molat/backend";
import type { Doc, EditorController, Schema } from "@molat/engine";
import type { StreamSession } from "@molat/format";
import type { AuthorNames, ViewOptions } from "@molat/view";
import type { ImageUploader } from "../image-upload.ts";
import type { MolatBubbleMenu } from "../bubble-menu.ts";
import type { MolatCommentPanel } from "../comment-panel.ts";
import type { MolatCommentPopover } from "../comment-popover.ts";
import type { MolatEditor, MolatEditorEventMap } from "../editor.ts";
import type { MolatFindBar } from "../find-bar.ts";
import type { EditorPeer } from "../peer-carets.ts";
import type { MolatEmojiMenu } from "../emoji-menu.ts";
import type { MolatLinkPopover } from "../link-popover.ts";
import type { MolatMentionMenu, PeopleSource } from "../mention-menu.ts";
import type { MolatPresentation, MolatPresentationEventMap } from "../presentation.ts";
import type { MolatSlashMenu } from "../slash-menu.ts";
import type { MolatStreamStatus } from "../stream-status.ts";
import type { MolatBlockMenu } from "../block-menu.ts";
import type { MolatMathPopover } from "../math-popover.ts";
import type { MolatTableMenu } from "../table-menu.ts";
import type { MolatToolbar } from "../toolbar.ts";

export interface MolatEditorProps {
  /** Wins over `doc` and `value`; null goes back to the element's own editor. */
  controller?: EditorController | null;
  /** The document for the element's own editor. Its own reported documents coming back are ignored. */
  doc?: Doc | null;
  /** The document as Molat JSON; as an attribute, it survives server rendering. */
  value?: string | null;
  /** Read when the element makes its own editor. */
  schema?: Schema;
  /** Read when the view mounts. */
  viewOptions?: ViewOptions;
  docChangeDelay?: number;
  /** People can read, select and copy the text but not change it. Can be switched at any time. */
  readOnly?: boolean;
  readonly?: boolean | "";
  /** The document takes no edits from this person: read-only, whatever `readOnly` says. */
  isLocked?: boolean;
  /** Where image files are uploaded (a backend's `assets`). The slash menu for this editor then offers a file and uploads pasted images. */
  assets?: ImageUploader | null;
  /** The document's id, passed to `assets` with each upload. */
  documentId?: string | null;
  /** Finds the name an author of suggestions and comments is shown by, instead of their id. Set it again when it knows more names. */
  authorNames?: AuthorNames | null;
  /** The other people in the document, whose carets are drawn in the text. */
  peers?: readonly EditorPeer[] | null;
  "doc-change-delay"?: number | string;
}

export interface ChromeProps {
  controller?: EditorController | null;
}

/**
 * The toolbar and bubble menu: `link-popover` is the id of the `<molat-link-popover>` their link button opens,
 * `comment-popover` the id of the `<molat-comment-popover>` their comment button opens, and `find-bar` the id of the
 * `<molat-find-bar>` the toolbar's Find button opens.
 */
export interface LinkingChromeProps extends ChromeProps {
  "link-popover"?: string;
  "comment-popover"?: string;
  "find-bar"?: string;
}

/** The comment popover and panel: where the document's comment threads are read and written. */
export interface CommentsProps extends ChromeProps {
  store?: CommentStore | null;
  documentId?: string | null;
}

export interface SlashMenuProps extends ChromeProps {
  /** The element people type in, or its id. */
  surface?: HTMLElement | string | null;
  /** Wins over the `assets` of the `<molat-editor>` the menu is pointed at. */
  assets?: ImageUploader | null;
  documentId?: string | null;
}

/** The status of an AI answer that is still arriving. `controller` is the editor it is written into. */
export interface StreamStatusProps extends ChromeProps {
  /** From `startStreamSession`; null when nothing is being written. */
  session?: StreamSession | null;
}

export interface EmojiMenuProps extends ChromeProps {
  /** The element people type in, or its id. */
  surface?: HTMLElement | string | null;
}

export interface MentionMenuProps extends ChromeProps {
  /** The element people type in, or its id. */
  surface?: HTMLElement | string | null;
  /** Who can be mentioned: an array, or a function that looks them up. Without it the menu never opens. */
  people?: PeopleSource | null;
}

/** The presentation: its editor, and the attributes that split and show the deck. */
export interface PresentationProps extends ChromeProps {
  /** Headings at this level or above start a slide: 1 to 6. Default: the highest level the document has more than once. */
  "heading-level"?: number | string;
  /** The top-level block type that holds speaker notes. Default "notes". */
  "notes-type"?: string;
  /** "light" (the default) or "dark". */
  theme?: string;
  /** A `<molat-presenter>` with the same `channel`, in another window of the same origin, follows and drives the deck. */
  "presenter-channel"?: string;
  /** The URL names the slide on screen (`#slide=<slide id>`). */
  "deep-link"?: boolean;
  /** Opening it also enters full screen. */
  fullscreen?: boolean;
}

/** Each tag with its element class, properties and events. */
export interface MolatElements {
  "molat-editor": { element: MolatEditor; props: MolatEditorProps; events: MolatEditorEventMap };
  "molat-toolbar": { element: MolatToolbar; props: LinkingChromeProps; events: {} };
  "molat-bubble-menu": { element: MolatBubbleMenu; props: LinkingChromeProps; events: {} };
  "molat-find-bar": { element: MolatFindBar; props: ChromeProps; events: {} };
  "molat-link-popover": { element: MolatLinkPopover; props: ChromeProps; events: {} };
  "molat-comment-popover": { element: MolatCommentPopover; props: CommentsProps; events: {} };
  "molat-comment-panel": { element: MolatCommentPanel; props: CommentsProps; events: {} };
  "molat-slash-menu": { element: MolatSlashMenu; props: SlashMenuProps; events: {} };
  "molat-emoji-menu": { element: MolatEmojiMenu; props: EmojiMenuProps; events: {} };
  "molat-mention-menu": { element: MolatMentionMenu; props: MentionMenuProps; events: {} };
  "molat-block-menu": { element: MolatBlockMenu; props: ChromeProps; events: {} };
  "molat-math-popover": { element: MolatMathPopover; props: ChromeProps; events: {} };
  "molat-table-menu": { element: MolatTableMenu; props: ChromeProps; events: {} };
  "molat-stream-status": { element: MolatStreamStatus; props: StreamStatusProps; events: {} };
  "molat-presentation": { element: MolatPresentation; props: PresentationProps; events: MolatPresentationEventMap };
}

/** Event props as React 19 and Svelte 5 spell them on custom elements: `on` + the event name. */
export type EventProps<Events> = { [Name in keyof Events & string as `on${Name}`]?: (event: Events[Name]) => void };
