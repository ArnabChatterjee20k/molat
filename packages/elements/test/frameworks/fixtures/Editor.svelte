<script lang="ts">
  import "@molat/elements";
  import type {} from "@molat/elements/svelte";
  import type { Doc } from "@molat/engine";

  let { doc = $bindable() }: { doc?: Doc } = $props();
</script>

<molat-editor aria-label="Document" {doc} onmolat-doc-change={(event) => (doc = event.detail.doc)}></molat-editor>
