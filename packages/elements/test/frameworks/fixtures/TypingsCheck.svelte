<!-- Type checks only (svelte-check, not vitest): the Svelte typings accept these and reject the marked lines. -->
<script lang="ts">
  import type {} from "@molat/elements/svelte";
  import type { EditorController } from "@molat/engine";

  let { controller }: { controller: EditorController } = $props();
</script>

<molat-editor {controller} docChangeDelay={200} onmolat-change={(event) => event.detail.docChanged}></molat-editor>
<molat-editor onmolat-doc-change={(event) => event.detail.doc.blocks} doc-change-delay="200" class="doc"></molat-editor>
<molat-toolbar {controller} link-popover="links"></molat-toolbar>
<molat-slash-menu {controller} surface="notes"></molat-slash-menu>
