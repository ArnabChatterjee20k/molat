<!-- `<molat-link-popover>` for Svelte 5. -->
<script lang="ts">
  import type { ComponentProps } from "svelte";
  import Chrome from "./Chrome.svelte";

  let props: Omit<ComponentProps<typeof Chrome>, "tag" | "surface" | "link-popover"> = $props();
  let chrome: ReturnType<typeof Chrome> | undefined;

  /** The element, once mounted. */
  export function getElement(): HTMLElement | null {
    return chrome?.getElement() ?? null;
  }
</script>

<Chrome bind:this={chrome} tag="molat-link-popover" {...props} />
