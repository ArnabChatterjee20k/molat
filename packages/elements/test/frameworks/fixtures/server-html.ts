// What svelte/server renders for Editor.svelte (checked in svelte-ssr.test.ts), for the hydration test.
// Svelte writes an object prop on an unknown tag as an attribute; the element doesn't read a `doc` attribute.
export const editorServerHtml = '<!--[--><molat-editor aria-label="Document" doc="[object Object]"></molat-editor><!--]-->';
