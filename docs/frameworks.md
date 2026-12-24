# Molat in React, Vue, Svelte, Angular and plain HTML

Molat's editor and its toolbar, menus and popover are custom elements (`<molat-editor>`, `<molat-toolbar>`, `<molat-bubble-menu>`, `<molat-slash-menu>`, `<molat-emoji-menu>`, `<molat-mention-menu>`, `<molat-link-popover>`, `<molat-table-menu>`, `<molat-find-bar>`, `<molat-block-menu>`, `<molat-math-popover>`), and so is the slide show, `<molat-presentation>`. They work in every framework as they are, so there are no wrapper packages. This page shows the few lines each framework needs.

Every React, Vue and Svelte example below is copied from a test fixture in `packages/elements/test/frameworks/fixtures/`. A test fails if this page and the fixture drift apart.

## The element

```ts
import "@molat/elements"; // registers every element in the browser; on the server it registers nothing
```

Import it once, in code that also runs in the browser (a client component or your app's entry). Importing it on the server is safe: it touches no `window`, `document` or `customElements`.

Give `<molat-editor>` a document and it makes its own editor, with undo history:

- **`doc`**: a Molat document (`{ blocks: [...] }`), set as a property.
- **`value`**: the same document as Molat JSON, as a property or an attribute. An attribute survives server rendering; `value=""` is an empty document.
- **`controller`**: an `EditorController` you made yourself (to share one editor with the toolbar and menus), or the one `connectBackend` sets for [a document from your backend](backend/connect.md). It wins over `doc` and `value`; setting it back to `null` returns to the element's own editor.

With none of them, the element shows nothing, so a server-rendered tag stays empty until the browser takes over. A `doc` or `value` set before the element first joins the page loads when it does, so `schema` can be set before or after it; until then `editor.doc` and `editor.controller` are null.

| Property | Attribute | What it is |
|---|---|---|
| `doc` | none | The document shown. A new document replaces the editor's content and history. |
| `value` | `value` | The document as Molat JSON, up to 4M characters (`MAX_VALUE_LENGTH`). Pass a larger document as `doc`. |
| `controller` | none | Your own `EditorController`. Setting a new one mounts a new view. |
| `schema` | none | The schema for the element's own editor. Read when it loads a `doc` or `value`. A new schema reloads the document while it's unedited, or one that failed to load if nothing was typed since. Set `schema` before `doc` (first in JSX): set after, a `molat-error` fires before the document loads. Keep the schema object stable (`useMemo`, a module constant): a new one rebuilds an unedited editor. |
| `viewOptions` | none | `@molat/view` options (renderers, keymap, input rules). Read when the view mounts. |
| `docChangeDelay` | `doc-change-delay` | Milliseconds the document must stay unchanged before `molat-doc-change`. Default 300. The property wins over the attribute. |
| `readOnly` | `readonly` | People can read, select and copy the text but not change it, and the toolbar and menus disable their commands. Switch it at any time; the selection stays. Commands your own code runs on the controller still apply. See [Read-only](accessibility.md#read-only). |
| `isLocked` | none | The document takes no edits from this person. While true the text is read-only whatever `readOnly` says. [`connectBackend`](backend/connect.md) sets it. |

| Event | `detail` | When |
|---|---|---|
| `molat-change` | `EditorChange` | After every transaction: typing, commands, remote and agent edits. |
| `molat-doc-change` | `{ doc }` | Once the document has stopped changing for `docChangeDelay` ms, and when the view unmounts with a change still pending, unless you load a new document (that drops the pending change). |
| `molat-error` | `{ code, message }` | A `doc` or `value` the element can't load (`invalid_value`, `too_large`, or the engine's codes such as `schema_violation` and `too_deep`). It keeps showing what it showed. |
| `molat-edit-refused` | `{ command, code, message }` | A key, typing, a paste or a drop did nothing, for a reason worth telling, such as `moved_text_place` or `too_large` (`RefusedEditCode` lists them). `message` is a plain sentence, which the element shows over the bottom of the text until the person's next edit or caret move. Call `preventDefault()` to show it yourself, or in another language. A held key fires it once. A key with nothing to do, such as Backspace at the start of the document, fires nothing; `viewOptions.onEditRefused` gets every refusal with the engine's own error. |

The element renders its document by itself, so **typing never re-renders your component**. Listening to `molat-change` doesn't either, unless your handler sets state.

**A controlled document is debounced.** Keep the document from `molat-doc-change` in state and pass it back as `doc`: the element recognises its own reports (the same object, or a copy with the same content, which is what Vue's `ref()` and Svelte's `$state` give back) and leaves the editor and the caret alone. That holds for any of its last 8 reports since the document loaded (`REMEMBERED_REPORTS`), in any order, so a save that answers late with an older report doesn't undo newer typing. Setting the same `doc` object or `value` again (a parent re-rendering) is ignored too, even one that failed to load: a new `schema` retries it. So keep the `doc` object stable (state, `useMemo`): a new object written inline, such as `doc={JSON.parse(saved)}`, replaces the content on every render. A `value` string compares by content, so it needs no care. Any other document replaces the content and the undo history. So to throw away edits, pass a document that differs from those reports, such as the one you started with: one with the same content as a recent report reads as that report coming back. Until you pass a report back, the document you started with is still the last one set, so pass a copy of it.

**Switching documents.** Loading another document drops a `molat-doc-change` that is still pending, so the last keystrokes (up to `docChangeDelay` ms of them) are never reported for the document you leave. Reporting them after the next one loads would make `onDocChange={setDoc}` load the old one back. To keep them, either save `editor.doc` before you set the next document, or key the element per document (`key={note.id}` in React and Vue, `{#key note.id}` in Svelte), so the old element reports its pending change when it unmounts.

A page that only needs to write can `import "@molat/elements/editing"` instead: the same elements without slides, version history and the review of suggestions, which is less to load. Types still come from `@molat/elements`, with `import type`. The chart panel is loaded the first time someone edits a chart, so its `edit()` isn't there before that.

Properties set before the element is defined are kept: Svelte, Vue `.prop` and plain scripts can set `doc` on the tag first. React 19 can't: on an undefined tag it writes `doc="[object Object]"` as an attribute instead. So in React, import `@molat/elements` (statically, as the examples do) before the tag renders. If you load it lazily with `defineElements()` from `@molat/elements/define`, render the tag only once that promise resolves.

### Typings

Each framework's typings are types only, with no runtime. Add one import anywhere in your project:

```ts
import type {} from "@molat/elements/react";  // TSX: React 19's JSX.IntrinsicElements
import type {} from "@molat/elements/vue";    // Vue templates (Volar, vue-tsc): GlobalComponents
import type {} from "@molat/elements/svelte"; // Svelte markup: SvelteHTMLElements
```

Props are typed as properties (`doc={doc}`), and events as `on` plus the event name (`onmolat-doc-change`, which React 19 and Svelte 5 both map to the `molat-doc-change` event).

`<molat-presentation>` is typed the same way: `controller` and `customBlocks` as properties, its attributes (`heading-level`, `notes-type`, `theme`, `presenter-channel`, `deep-link`, `fullscreen`), and its two events, `slidechange` (`detail` is `{ index, slide, via }`) and `presentationclose`. In React 19 and Svelte 5 that is `onslidechange` and `onpresentationclose`; in Vue, `@slidechange` and `@presentationclose`:

```tsx
<molat-presentation controller={editor} heading-level={2} onslidechange={(event) => setSlide(event.detail.index)} />
```

Call `open()` on the element (from a ref) to start the show.

## Light and dark

One CSS property switches every colour: `color-scheme`. The toolbar, menus, popovers, panels, charts and review marks follow the `color-scheme` of your page. There is no Molat attribute to set.

```css
@import "@molat/elements/styles.css";

:root { color-scheme: light dark; } /* follows the operating system */
/* or: color-scheme: dark;             always dark */
```

- **A page that declares nothing is light**, also on a dark system. So a dark page must declare `color-scheme: dark`, or `light dark` if it follows the system. Without it you get a light toolbar and light review marks on your dark background.
- **A theme button** only has to change that property, for example with `[data-theme="dark"] { color-scheme: dark; }` on `<html>`.
- **Part of a page** can have its own scheme: set `color-scheme` on an element around the editor, its toolbar and its menus. Popups open in the top layer but keep the scheme of where they are in the DOM.
- **The text and background of the document are your page's own.** Give both a colour for each scheme, for example `color: light-dark(#1c1c1e, #ececf0)`.
- **To use your own colours**, set the `--molat-*` variables from `styles.css` after the import, such as `--molat-surface: light-dark(#fff, #101014)`.
- **Slides keep their own theme** (`theme="dark"` on `<molat-presentation>`), whatever the page uses. A slide theme of your own sets `--molat-slide-color-scheme` to `light` or `dark` beside its other `--molat-slide-*` variables.
- **A chart** (`<molat-chart>`) follows the page too, unless you give it `theme="light"` or `theme="dark"`.

## React 19

React 19 sets props on a custom element as properties, and turns `onmolat-doc-change` into a `molat-doc-change` listener. In an app rendered only in the browser (Vite, for example), that's all you need:

<!-- fixture: Editor.tsx -->
```tsx
"use client";
import "@molat/elements";
import type {} from "@molat/elements/react";
import type { Doc } from "@molat/engine";

export function Editor({ doc, onDocChange }: { doc?: Doc; onDocChange?: (doc: Doc) => void }) {
  return <molat-editor aria-label="Document" doc={doc} onmolat-doc-change={(event) => onDocChange?.(event.detail.doc)} />;
}
```

Use it controlled with `const [doc, setDoc] = useState(initialDoc)` and `<Editor doc={doc} onDocChange={setDoc} />`.

**Server rendering (Next.js App Router, Remix and similar).** The tag server-renders as a bare `<molat-editor aria-label="Document"></molat-editor>` and upgrades in the browser. One catch: React 19 doesn't set properties or add `on…` listeners on a custom element it *hydrates* (react-dom 19.3 only compares them). A test pins this, so it will fail when React changes. In a server-rendered app, set them in a ref callback, which also runs after hydration:

<!-- fixture: ServerRenderedEditor.tsx -->
```tsx
"use client";
import "@molat/elements";
import type {} from "@molat/elements/react";
import type { Doc } from "@molat/engine";

// React 19 doesn't set properties or add `on…` listeners on an element it hydrates, so a ref callback does both.
export function ServerRenderedEditor({ doc, onDocChange }: { doc: Doc; onDocChange?: (doc: Doc) => void }) {
  return (
    <molat-editor
      aria-label="Document"
      ref={(editor) => {
        if (!editor) return;
        editor.doc = doc;
        const listener = (event: CustomEvent<{ readonly doc: Doc }>) => onDocChange?.(event.detail.doc);
        editor.addEventListener("molat-doc-change", listener);
        return () => editor.removeEventListener("molat-doc-change", listener);
      }}
    />
  );
}
```

A server component can render `<molat-editor>` directly. Only the component that sets `doc` needs `"use client"`. Or render `value={JSON.stringify(doc)}` instead: it's an attribute, so the document is in the HTML and loads when the element upgrades. Listening for `molat-doc-change` after hydration still needs the ref callback.

The toolbar, menus and panels can be rendered on the server as they are: a tag that comes with the page stays empty until you set its `controller`. Set it after hydration: from a ref callback, or from state that is empty on the first render. A controller that is there on the first render never arrives, because React sets no properties on a tag it hydrates. Without one they fill themselves in after 3 seconds, do nothing, and say so in the console.

An editor with a `value`, `<molat-chart>` and `<molat-history-panel>` fill themselves in as soon as they are defined, which can be before React hydrates. React then finds content it didn't render, reports a hydration error and draws the page again. Two props tell it that the content isn't its own:

```tsx
const drawsItself = { dangerouslySetInnerHTML: { __html: "" }, suppressHydrationWarning: true };

<molat-editor aria-label="Document" value={JSON.stringify(doc)} {...drawsItself} />
```

**React 18** sets every prop as an attribute and doesn't listen for custom events, and it ignores a cleanup returned from a ref callback. Use a ref and an effect instead. This is untested here, since the repo tests React 19:

```tsx
const ref = useRef<MolatEditor>(null);
useEffect(() => {
  const editor = ref.current!;
  editor.doc = doc;
  const listener = (event: CustomEvent<{ readonly doc: Doc }>) => onDocChange?.(event.detail.doc);
  editor.addEventListener("molat-doc-change", listener);
  return () => editor.removeEventListener("molat-doc-change", listener);
}, [doc, onDocChange]);
return <molat-editor ref={ref} aria-label="Document" />;
```

## Vue 3

Tell Vue's template compiler that `molat-*` tags are custom elements, not Vue components. With Vite:

```ts
vue({ template: { compilerOptions: { isCustomElement: (tag) => tag.startsWith("molat-") } } })
```

(Without a build step, use `app.config.compilerOptions.isCustomElement`.) Then:

<!-- fixture: Editor.vue -->
```vue
<script setup lang="ts">
import "@molat/elements";
import type {} from "@molat/elements/vue";
import type { Doc } from "@molat/engine";

const doc = defineModel<Doc>("doc");
</script>

<template>
  <molat-editor aria-label="Document" :doc.prop="doc" @molat-doc-change="doc = $event.detail.doc" />
</template>
```

Use it as `<Editor v-model:doc="doc" />`, with `doc` in a `ref()`.

Vue turns a `null` or `undefined` DOM property into the property's empty value, so `:value="note?.body"` becomes `value=""`, an empty document, while the note loads; and `:docChangeDelay.prop` left undefined becomes `0`. Render the tag under `v-if` until there's a document, and leave out props you don't set.

`.prop` sets `doc` as a property (the element picks it up even if it's defined later) and keeps it out of the server-rendered HTML. Vue doesn't camelize a `.prop` name, so write other properties as they are spelled: `:docChangeDelay.prop`, not `:doc-change-delay.prop`. A plain `doc-change-delay="500"` attribute works too. Vue also sets props as properties on hydration, so server rendering (Nuxt) needs nothing more.

## Svelte 5

Svelte 5 sets props on a custom element as properties, and `onmolat-doc-change` listens for `molat-doc-change`:

<!-- fixture: Editor.svelte -->
```svelte
<script lang="ts">
  import "@molat/elements";
  import type {} from "@molat/elements/svelte";
  import type { Doc } from "@molat/engine";

  let { doc = $bindable() }: { doc?: Doc } = $props();
</script>

<molat-editor aria-label="Document" {doc} onmolat-doc-change={(event) => (doc = event.detail.doc)}></molat-editor>
```

Use it as `<Editor bind:doc />`, with `doc` in `$state`.

With server rendering (SvelteKit), Svelte writes object props into the HTML as text (`doc="[object Object]"`). That's harmless: the element ignores a `doc` attribute, and hydration sets the real property.

## Angular

Let the component use custom elements with `CUSTOM_ELEMENTS_SCHEMA`. Then `[doc]` sets the property, and `(molat-doc-change)` listens for the event:

```ts
import { Component, CUSTOM_ELEMENTS_SCHEMA, model } from "@angular/core";
import "@molat/elements";
import type { Doc } from "@molat/engine";

@Component({
  selector: "app-editor",
  schemas: [CUSTOM_ELEMENTS_SCHEMA],
  template: `
    <molat-editor
      aria-label="Document"
      [doc]="doc()"
      (molat-doc-change)="doc.set($any($event).detail.doc)"
    ></molat-editor>
  `,
})
export class EditorComponent {
  doc = model<Doc>(); // [(doc)]="doc" in the parent
}
```

This example isn't tested in this repo: Angular isn't one of its dependencies.

## Emoji menu

Add `<molat-emoji-menu>` beside the slash menu, with the same `surface` and `controller`:

```html
<molat-slash-menu surface="notes"></molat-slash-menu>
<molat-emoji-menu surface="notes"></molat-emoji-menu>
```

Typing `:` and at least two letters at the start of a word lists the emoji whose name or keywords match; the arrow keys and Enter (or Tab, or a click) put one in place of what was typed, and one undo brings that back. A name written in full with both colons, such as `:tada:` or `:+1:`, becomes its emoji at once. `:)`, `10:30`, `http://` and `a:b` are left alone, and nothing happens in code. While the page has this menu, the slash menu also lists "Emoji", which opens it.

An emoji is plain text in the document, so every format and older client reads it. The list of about 800 common emoji is a separate chunk that loads the first time the menu opens. Names are in English.

## Mention menu

`<molat-mention-menu>` lists people when someone types `@` at the start of a word. Set `people` from your code; until then the menu never opens and the slash menu doesn't offer it.

```ts
import type { MolatEditor } from "@molat/elements";

const mentions = document.querySelector("molat-mention-menu")!;
mentions.controller = document.querySelector<MolatEditor>("#notes")!.controller;
mentions.surface = "notes";

// Everyone, when the list is short.
mentions.people = [{ id: "u1", label: "Ada Lovelace", description: "Engineering", avatar: "/ada.png" }];

// Or a lookup, called with what was typed after the "@".
mentions.people = async (query, { signal }) => {
  const response = await fetch(`/people?q=${encodeURIComponent(query)}`, { signal });
  return response.json();
};
```

A list is searched by name and description, without case or accents. A function is called at once when the menu opens and then whenever typing pauses; `signal` is aborted when its answer is no longer wanted, and a late answer is dropped. The menu says so while it waits, when no one matches and when the lookup fails. At most 20 people are listed.

Choosing someone puts a `mention` atom, `{ id, label }`, and a space in place of what was typed. Only the id and the name are kept in the document, so a mention keeps the name it was written with when the person is renamed. Names are shown as text, and a picture whose address isn't safe is left out. Style mentions with `--molat-mention-color` and `--molat-mention-background`.

A mention is drawn in blue, light or dark as the page's `color-scheme` says. On a dark page that doesn't set `color-scheme: dark`, set `--molat-mention-color` and `--molat-mention-background` instead.

The menu only writes the mention. Telling the person is up to your app.

## Plain HTML

```html
<molat-toolbar link-popover="links"></molat-toolbar>
<molat-editor id="notes" aria-label="Notes" value="" doc-change-delay="500"></molat-editor>
<molat-slash-menu surface="notes"></molat-slash-menu>
<molat-link-popover id="links"></molat-link-popover>
<script type="module">
  import "@molat/elements";
  const editor = document.querySelector("molat-editor");
  for (const element of document.querySelectorAll("molat-toolbar, molat-slash-menu, molat-link-popover")) {
    element.controller = editor.controller; // the editor's own, made from its value
  }
  editor.addEventListener("molat-doc-change", (event) => save(event.detail.doc));
</script>
```

A bad `value` in the HTML fires `molat-error` while the element upgrades, before a page script can listen; check `editor.controller` (null when nothing loaded). The element's own controller is made from its document, so a new `doc`, `value` or `schema` replaces `editor.controller`: set the toolbar's and menus' `controller` again after loading one. The toolbar and bubble menu show their Link button only while the page has a `<molat-link-popover>`. Put a `<molat-find-bar>` with the same `controller` right before the `<molat-editor>` to give it find and replace on Mod+F and a Find button in its toolbar; without one the key opens the browser's own find, which misses the parts of a long document that aren't drawn yet. Set `--molat-find-bar-top` to keep it clear of a header that stays at the top of the page. To share one editor that never changes, make it yourself and set it as every element's `controller`. An editor from `createEditor` can't measure the screen or take focus itself; the menus do both through the `<molat-editor>` that shows it, so there is nothing to forward. When two `<molat-editor>` elements show the same controller, the one the user last focused places the menus and gets focus back after a toolbar or menu press. Before either has had focus, the element that made the controller (its own editor) answers, and otherwise the newest one does. Both elements show the same document and selection, so the menus act on the same content whichever element answers.

## Without the element

A page that mounts the view on its own with `mountView` from `@molat/view` pastes plain text only, line by line, unless it says how to read more. `@molat/elements/paste-html` has the two readers `<molat-editor>` uses, and importing it defines no elements:

```ts
import { createEditor } from "@molat/engine";
import { readPastedHtml, readPastedText } from "@molat/elements/paste-html";
import { mountView } from "@molat/view";

const editor = createEditor({ doc });
mountView(document.getElementById("editor")!, editor, {
  readPastedHtml: (html) => readPastedHtml(html), // headings, lists, tables, links, …
  readPastedText: (text) => readPastedText(text), // tab-separated text becomes a table
});
```

Unsafe links and images are dropped. Both take a schema as their second argument, for a document with blocks of its own: `pasteSchema(customBlocks)` makes one from the default schema.
