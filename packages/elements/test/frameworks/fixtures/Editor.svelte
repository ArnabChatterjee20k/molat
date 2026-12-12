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
