<!-- Type checks only (vue-tsc, not vitest): the Vue typings accept these and reject the marked lines. -->
<script setup lang="ts">
import type {} from "@molat/elements/vue";
import type { EditorController } from "@molat/engine";

defineProps<{ controller: EditorController }>();
</script>

<template>
  <molat-editor :controller.prop="controller" :doc-change-delay="200" @molat-change="(event) => event.detail.docChanged" />
  <molat-editor @molat-doc-change="(event) => event.detail.doc.blocks" class="doc" />
  <molat-toolbar :controller.prop="controller" link-popover="links" />
  <!-- @vue-expect-error a controller is an EditorController, not a string -->
  <molat-editor controller="nope" />
  <!-- @vue-expect-error molat-change carries an EditorChange, which has no `nope` -->
  <molat-editor @molat-change="(event) => event.detail.nope" />
</template>
