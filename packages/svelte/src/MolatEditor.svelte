<!--
  `<molat-editor>` for Svelte 5. Safe to import and render on the server: the element registers in
  the browser, after mount. Typing never re-renders anything. Callback props are read when an event
  fires, so they're always the latest. `bind:this` gives `focus()`, `getElement()` and `getView()`.
-->
<script lang="ts">
  import type { HTMLAttributes } from "svelte/elements";
  import type { Doc, EditorChange, EditorController } from "@molat/engine";
  import type { MolatEditor as MolatEditorElement } from "@molat/elements";
  import { defineElements } from "@molat/elements/define";
  import type { EditorView, ViewOptions } from "@molat/view";

  interface Props extends HTMLAttributes<HTMLElement> {
    /** The editor to show. A new controller mounts a new view; the same one is never mounted twice. */
    controller: EditorController | null;
    /** Read when the view mounts. Changing it later has no effect until the controller changes. */
    viewOptions?: ViewOptions;
    /** After every transaction. */
    onChange?: (change: EditorChange) => void;
    /** Opt-in controlled value: the document, once it has stopped changing for `docChangeDelay` ms. */
    onDocChange?: (doc: Doc) => void;
    /** Default 300. */
    docChangeDelay?: number;
    /** Handed to the element's `backend` property untouched, when given (issue #104). */
    backend?: unknown;
  }

  let { controller, viewOptions, onChange, onDocChange, docChangeDelay, backend, ...attributes }: Props = $props();
  let element: MolatEditorElement | undefined;

  /** The `<molat-editor>` element, once mounted. */
  export function getElement(): MolatEditorElement | null {
    return element ?? null;
  }

  /** The editing view, once the element is registered and has a controller. */
  export function getView(): EditorView | null {
    return element?.view ?? null;
  }

  /** Focuses the text box and shows the controller's selection. */
  export function focus(): void {
    element?.view?.focus();
  }

  $effect(() => {
    const target = element!;
    const onElementChange = (event: CustomEvent<EditorChange>) => onChange?.(event.detail);
    const onElementDocChange = (event: CustomEvent<{ readonly doc: Doc }>) => onDocChange?.(event.detail.doc);
    target.addEventListener("molat-change", onElementChange);
    target.addEventListener("molat-doc-change", onElementDocChange);
    return () => {
      target.removeEventListener("molat-change", onElementChange);
      target.removeEventListener("molat-doc-change", onElementDocChange);
    };
  });

  $effect(() => {
    const next = { controller, viewOptions, docChangeDelay, backend };
    let isCurrent = true;
    void defineElements().then(({ DEFAULT_DOC_CHANGE_DELAY }) => {
      if (!isCurrent || !element) return;
      element.docChangeDelay = next.docChangeDelay ?? DEFAULT_DOC_CHANGE_DELAY;
      element.viewOptions = next.viewOptions ?? {};
      if (next.backend !== undefined) (element as { backend?: unknown }).backend = next.backend;
      element.controller = next.controller;
    });
    return () => {
      isCurrent = false;
    };
  });
</script>

<molat-editor bind:this={element} {...attributes}></molat-editor>
