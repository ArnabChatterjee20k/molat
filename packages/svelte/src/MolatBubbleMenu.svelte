<!-- `<molat-bubble-menu>` for Svelte 5. `link-popover="id"` names the `<molat-link-popover>` the link button opens. -->
<script lang="ts">
  import type { ComponentProps } from "svelte";
  import Chrome from "./Chrome.svelte";

  let props: Omit<ComponentProps<typeof Chrome>, "tag" | "surface"> = $props();
  let chrome: ReturnType<typeof Chrome> | undefined;

  /** The element, once mounted. */
  export function getElement(): HTMLElement | null {
    return chrome?.getElement() ?? null;
  }
</script>

<Chrome bind:this={chrome} tag="molat-bubble-menu" {...props} />
