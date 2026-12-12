<!-- Renders one of Molat's chrome elements and hands it the controller once it's registered. -->
<script lang="ts">
  import type { HTMLAttributes } from "svelte/elements";
  import type { EditorController } from "@molat/engine";
  import { defineElements } from "@molat/elements/define";

  interface Props extends HTMLAttributes<HTMLElement> {
    tag: "molat-toolbar" | "molat-bubble-menu" | "molat-link-popover" | "molat-slash-menu";
    controller: EditorController | null;
    /** Toolbar and bubble menu: the id of the `<molat-link-popover>` the link button opens. */
    "link-popover"?: string;
    /** Slash menu: the id of the element people type in; a `<MolatEditor>`'s id works. */
    surface?: string;
  }

  let { tag, controller, ...attributes }: Props = $props();
  let element: (HTMLElement & { controller: EditorController | null }) | undefined;

  /** The element, once mounted. */
  export function getElement(): HTMLElement | null {
    return element ?? null;
  }

  $effect(() => {
    const next = controller;
    let isCurrent = true;
    void defineElements().then(() => {
      if (isCurrent && element) element.controller = next;
    });
    return () => {
      isCurrent = false;
    };
  });
</script>

<svelte:element this={tag} bind:this={element} {...attributes}></svelte:element>
