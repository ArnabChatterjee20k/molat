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
    :doc-change-delay.prop="docChangeDelay"
    @molat-change="emit('change', $event.detail)"
    @molat-doc-change="emit('docChange', $event.detail.doc)"
  />
</template>
