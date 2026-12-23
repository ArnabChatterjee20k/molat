<!-- Type checks only (vue-tsc, not vitest): the Vue typings accept these and reject the marked lines. -->
<script setup lang="ts">
import type {} from "@molat/elements/vue";
import type { Doc, EditorController } from "@molat/engine";
import type { StreamSession } from "@molat/format";

defineProps<{ controller: EditorController; doc: Doc; session: StreamSession }>();
</script>

<template>
  <molat-editor :controller.prop="controller" :doc-change-delay="200" @molat-change="(event) => event.detail.docChanged" />
  <molat-editor @molat-doc-change="(event) => event.detail.doc.blocks" class="doc" />
  <molat-editor :doc.prop="doc" value="" @molat-error="(event) => event.detail.code" />
  <molat-toolbar :controller.prop="controller" link-popover="links" />
  <molat-presentation :controller.prop="controller" heading-level="2" presenter-channel="talk" @slidechange="(event) => event.detail.slide.id" @presentationclose="(event) => event.type" />
  <molat-stream-status :controller.prop="controller" :session.prop="session" />
  <!-- @vue-expect-error a session comes from startStreamSession, not a string -->
  <molat-stream-status session="nope" />
  <!-- @vue-expect-error a controller is an EditorController, not a string -->
  <molat-editor controller="nope" />
  <!-- @vue-expect-error molat-change carries an EditorChange, which has no `nope` -->
  <molat-editor @molat-change="(event) => event.detail.nope" />
  <!-- @vue-expect-error a doc is a Doc, not a string (that is `value`) -->
  <molat-editor doc="nope" />
  <!-- @vue-expect-error molat-error carries { code, message } -->
  <molat-editor @molat-error="(event) => event.detail.nope" />
  <!-- @vue-expect-error slidechange carries { index, slide, via } -->
  <molat-presentation @slidechange="(event) => event.detail.nope" />
</template>
