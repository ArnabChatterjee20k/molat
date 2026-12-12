<!-- `<molat-slash-menu>` for Svelte 5. `surface="id"` names the element people type in: a `<MolatEditor>`'s id works. -->
<script lang="ts">
  import type { ComponentProps } from "svelte";
  import Chrome from "./Chrome.svelte";

  let props: Omit<ComponentProps<typeof Chrome>, "tag" | "link-popover"> = $props();
  let chrome: ReturnType<typeof Chrome> | undefined;

  /** The element, once mounted. */
  export function getElement(): HTMLElement | null {
    return chrome?.getElement() ?? null;
  }
</script>

<Chrome bind:this={chrome} tag="molat-slash-menu" {...props} />
