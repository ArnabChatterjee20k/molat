<!-- Type checks only (svelte-check, not vitest): the Svelte typings accept these and reject the marked lines. -->
<script lang="ts">
  import type {} from "@molat/elements/svelte";
  import type { Doc, EditorController } from "@molat/engine";
  import type { StreamSession } from "@molat/format";

  let { controller, doc, session }: { controller: EditorController; doc: Doc; session: StreamSession } = $props();
</script>

<molat-editor {controller} docChangeDelay={200} onmolat-change={(event) => event.detail.docChanged}></molat-editor>
<molat-editor onmolat-doc-change={(event) => event.detail.doc.blocks} doc-change-delay="200" class="doc"></molat-editor>
<molat-editor {doc} value="" onmolat-error={(event) => event.detail.code}></molat-editor>
<molat-toolbar {controller} link-popover="links"></molat-toolbar>
<molat-slash-menu {controller} surface="notes"></molat-slash-menu>
<molat-presentation {controller} heading-level={2} presenter-channel="talk" onslidechange={(event) => event.detail.slide.id} onpresentationclose={(event) => event.type}></molat-presentation>
<molat-stream-status {controller} {session}></molat-stream-status>
