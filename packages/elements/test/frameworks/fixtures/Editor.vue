<script setup lang="ts">
import "@molat/elements";
import type {} from "@molat/elements/vue";
import type { Doc } from "@molat/engine";

const doc = defineModel<Doc>("doc");
</script>

<template>
  <molat-editor aria-label="Document" :doc.prop="doc" @molat-doc-change="doc = $event.detail.doc" />
</template>
