# Molat in React, Vue, Svelte, Angular and plain HTML

Molat's editor and its toolbar, menus and popover are custom elements (`<molat-editor>`, `<molat-toolbar>`, `<molat-bubble-menu>`, `<molat-slash-menu>`, `<molat-link-popover>`). They work in every framework as they are, so there are no wrapper packages. This page shows the few lines each framework needs.

Every example below is copied from a test fixture in `packages/elements/test/frameworks/fixtures/`. A test fails if this page and the fixture drift apart.

## The element

```ts
import "@molat/elements"; // registers every element in the browser; on the server it registers nothing
```

Import it once, in code that also runs in the browser (a client component or your app's entry). Importing it on the server is safe: it touches no `window`, `document` or `customElements`.

Properties set before the element is defined are kept: Svelte, Vue `.prop` and plain scripts can set `controller` on the tag first, and the element picks the value up when it's defined. React 19 can't: it checks whether the element has a `controller` property, finds none on an undefined tag, and writes `controller="[object Object]"` as an attribute instead. So in React, import `@molat/elements` (statically, as the examples do) before the tag renders. If you load it lazily with `defineElements()` from `@molat/elements/define`, render the tag only once that promise resolves.

| Property | Attribute | What it is |
|---|---|---|
| `controller` | none | The `EditorController` to show. Setting a new one mounts a new view. |
| `viewOptions` | none | `@molat/view` options (renderers, keymap, input rules). Read when the view mounts. |
| `docChangeDelay` | `doc-change-delay` | Milliseconds the document must stay unchanged before `molat-doc-change`. Default 300. The property wins over the attribute. |
| `backend` | none | Coming with #104. Set it the same way as `controller`. |

| Event | `detail` | When |
|---|---|---|
| `molat-change` | `EditorChange` | After every transaction: typing, commands, remote and agent edits. |
| `molat-doc-change` | `{ doc }` | Once the document has stopped changing for `docChangeDelay` ms, and when the view unmounts with a change still pending. |

The element renders its document by itself, so **typing never re-renders your component**. Listening to `molat-change` doesn't either, unless your handler sets state.

**A controlled value is opt-in and debounced.** Keep the document you get from `molat-doc-change` (for example, to save it). Don't feed a per-keystroke value back into the editor: that's what causes re-render storms. Passing a document in, rather than a controller, is #120.

### Typings

Each framework's typings are types only, with no runtime. Add one import anywhere in your project:

```ts
import type {} from "@molat/elements/react";  // TSX: React 19's JSX.IntrinsicElements
import type {} from "@molat/elements/vue";    // Vue templates (Volar, vue-tsc): GlobalComponents
import type {} from "@molat/elements/svelte"; // Svelte markup: SvelteHTMLElements
```

Props are typed as properties (`controller={controller}`), and events as `on` plus the event name (`onmolat-change`, which React 19 and Svelte 5 both map to the `molat-change` event).

## React 19

React 19 sets props on a custom element as properties, and turns `onmolat-change` into a `molat-change` listener. In an app rendered only in the browser (Vite, for example), that's all you need:

<!-- fixture: Editor.tsx -->
```tsx
"use client";
import "@molat/elements";
import type {} from "@molat/elements/react";
import type { Doc, EditorChange, EditorController } from "@molat/engine";

interface Props {
  controller: EditorController;
  docChangeDelay?: number;
  onChange?: (change: EditorChange) => void;
  onDocChange?: (doc: Doc) => void;
}

export function Editor({ controller, docChangeDelay, onChange, onDocChange }: Props) {
  return (
    <molat-editor
      aria-label="Document"
      controller={controller}
      docChangeDelay={docChangeDelay}
      onmolat-change={(event) => onChange?.(event.detail)}
      onmolat-doc-change={(event) => onDocChange?.(event.detail.doc)}
    />
  );
}
```

**Server rendering (Next.js App Router, Remix and similar).** The tag server-renders as a bare `<molat-editor aria-label="Document"></molat-editor>` and upgrades in the browser, with no wrapper. One catch: React 19 doesn't set properties or add `on…` listeners on a custom element it *hydrates* (react-dom 19.3 only compares them). A test pins this, so it will fail when React changes. In a server-rendered app, set them in a ref callback, which also runs after hydration:

<!-- fixture: ServerRenderedEditor.tsx -->
```tsx
"use client";
import "@molat/elements";
import type {} from "@molat/elements/react";
import type { Doc, EditorChange, EditorController } from "@molat/engine";

interface Props {
  controller: EditorController;
  onChange?: (change: EditorChange) => void;
  onDocChange?: (doc: Doc) => void;
}

// React 19 doesn't set properties or add `on…` listeners on a custom element it hydrates,
// so a server-rendered editor gets them from a ref callback, which runs after hydration too.
export function ServerRenderedEditor({ controller, onChange, onDocChange }: Props) {
  return (
    <molat-editor
      aria-label="Document"
      ref={(editor) => {
        if (!editor) return;
        editor.controller = controller;
        const change = (event: CustomEvent<EditorChange>) => onChange?.(event.detail);
        const docChange = (event: CustomEvent<{ readonly doc: Doc }>) => onDocChange?.(event.detail.doc);
        editor.addEventListener("molat-change", change);
        editor.addEventListener("molat-doc-change", docChange);
        return () => {
          editor.removeEventListener("molat-change", change);
          editor.removeEventListener("molat-doc-change", docChange);
        };
      }}
    />
  );
}
```

A server component can render `<molat-editor>` directly. Only the component that sets the controller needs `"use client"`.

**React 18** sets every prop as an attribute and doesn't listen for custom events, and it ignores a cleanup returned from a ref callback, so the pattern above would add listeners on every render. Use a ref and an effect instead. This is untested here, since the repo tests React 19:

```tsx
const ref = useRef<MolatEditor>(null);
useEffect(() => {
  const editor = ref.current!;
  editor.controller = controller;
  const listener = (event: CustomEvent<EditorChange>) => onChange?.(event.detail);
  editor.addEventListener("molat-change", listener);
  return () => editor.removeEventListener("molat-change", listener);
}, [controller, onChange]);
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
import type { Doc, EditorChange, EditorController } from "@molat/engine";

defineProps<{ controller: EditorController; docChangeDelay?: number }>();
const emit = defineEmits<{ change: [change: EditorChange]; docChange: [doc: Doc] }>();
</script>

<template>
  <molat-editor
    aria-label="Document"
    :controller.prop="controller"
    :docChangeDelay.prop="docChangeDelay"
    @molat-change="emit('change', $event.detail)"
    @molat-doc-change="emit('docChange', $event.detail.doc)"
  />
</template>
```

`.prop` sets `controller` as a property (the element picks it up even if it's defined later), and keeps it out of the server-rendered HTML. Vue doesn't camelize a `.prop` name, so write it as the property is spelled: `:docChangeDelay.prop`, not `:doc-change-delay.prop`. A plain `doc-change-delay="500"` attribute works too. Vue also sets props as properties on hydration, so server rendering (Nuxt) needs nothing more.

## Svelte 5

Svelte 5 sets props on a custom element as properties, and `onmolat-change` listens for `molat-change`:

<!-- fixture: Editor.svelte -->
```svelte
<script lang="ts">
  import "@molat/elements";
  import type {} from "@molat/elements/svelte";
  import type { Doc, EditorChange, EditorController } from "@molat/engine";

  interface Props {
    controller: EditorController;
    docChangeDelay?: number;
    onChange?: (change: EditorChange) => void;
    onDocChange?: (doc: Doc) => void;
  }

  let { controller, docChangeDelay, onChange, onDocChange }: Props = $props();
</script>

<molat-editor
  aria-label="Document"
  {controller}
  {docChangeDelay}
  onmolat-change={(event) => onChange?.(event.detail)}
  onmolat-doc-change={(event) => onDocChange?.(event.detail.doc)}
></molat-editor>
```

With server rendering (SvelteKit), Svelte writes object props into the HTML as text (`controller="[object Object]"`). That's harmless: the element ignores the attribute, and hydration sets the real property.

## Angular

Let the component use custom elements with `CUSTOM_ELEMENTS_SCHEMA`. Then `[controller]` sets the property, and `(molat-change)` listens for the event:

```ts
import { Component, CUSTOM_ELEMENTS_SCHEMA, input, output } from "@angular/core";
import "@molat/elements";
import type { Doc, EditorChange, EditorController } from "@molat/engine";

@Component({
  selector: "app-editor",
  schemas: [CUSTOM_ELEMENTS_SCHEMA],
  template: `
    <molat-editor
      aria-label="Document"
      [controller]="controller()"
      (molat-change)="change.emit($any($event).detail)"
      (molat-doc-change)="docChange.emit($any($event).detail.doc)"
    ></molat-editor>
  `,
})
export class EditorComponent {
  controller = input.required<EditorController>();
  change = output<EditorChange>();
  docChange = output<Doc>();
}
```

This example isn't tested in this repo: Angular isn't one of its dependencies.

## Plain HTML

```html
<molat-toolbar link-popover="links"></molat-toolbar>
<molat-editor id="notes" aria-label="Notes" doc-change-delay="500"></molat-editor>
<molat-slash-menu surface="notes"></molat-slash-menu>
<molat-link-popover id="links"></molat-link-popover>
<script type="module">
  import "@molat/elements";
  const controller = createController(); // your EditorController
  for (const element of document.querySelectorAll("molat-editor, molat-toolbar, molat-slash-menu, molat-link-popover")) {
    element.controller = controller;
  }
  const editor = document.querySelector("molat-editor");
  editor.addEventListener("molat-change", (event) => console.log(event.detail));
  editor.addEventListener("molat-doc-change", (event) => save(event.detail.doc));
</script>
```
