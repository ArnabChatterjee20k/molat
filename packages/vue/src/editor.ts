import { defineComponent, h, onBeforeUnmount, onMounted, shallowRef, watch, type PropType } from "vue";
import type { Doc, EditorChange, EditorController } from "@molat/engine";
import type { MolatEditor as MolatEditorElement } from "@molat/elements";
import type { EditorView, ViewOptions } from "@molat/view";
import { defineElements } from "@molat/elements/define";

/** What a template ref to `<MolatEditor>` exposes. */
export interface MolatEditorHandle {
  /** The `<molat-editor>` element, once mounted. */
  readonly element: MolatEditorElement | null;
  /** The editing view, once the element is registered and has a controller. */
  readonly view: EditorView | null;
  /** Focuses the text box and shows the controller's selection. */
  focus(): void;
}

/**
 * `<molat-editor>` for Vue 3. Safe to import and render on the server: the element registers in
 * the browser, after mount. Typing never re-renders anything. Events:
 * - `change` (EditorChange) after every transaction;
 * - `doc-change` (Doc), opt-in controlled value: once the document has stopped changing for `docChangeDelay` ms.
 */
export const MolatEditor = defineComponent({
  name: "MolatEditor",
  props: {
    /** The editor to show. A new controller mounts a new view; the same one is never mounted twice. */
    controller: { type: Object as PropType<EditorController | null>, default: null },
    /** Read when the view mounts. Changing it later has no effect until the controller changes. */
    viewOptions: { type: Object as PropType<ViewOptions>, default: undefined },
    /** Default 300. */
    docChangeDelay: { type: Number, default: undefined },
    /** Handed to the element's `backend` property untouched, when given (issue #104). */
    backend: { type: null as unknown as PropType<unknown>, required: false },
  },
  emits: {
    change: (_change: EditorChange) => true,
    docChange: (_doc: Doc) => true,
  },
  setup(props, { emit, expose }) {
    const element = shallowRef<MolatEditorElement | null>(null);
    // emit() looks up the parent's current listener each time, so handlers are never stale.
    const onElementChange = (event: CustomEvent<EditorChange>) => emit("change", event.detail);
    const onElementDocChange = (event: CustomEvent<{ readonly doc: Doc }>) => emit("docChange", event.detail.doc);
    let isMounted = false;

    const handle: MolatEditorHandle = {
      get element() {
        return element.value;
      },
      get view() {
        return element.value?.view ?? null;
      },
      focus() {
        element.value?.view?.focus();
      },
    };
    expose(handle);

    onMounted(() => {
      isMounted = true;
      element.value!.addEventListener("molat-change", onElementChange);
      element.value!.addEventListener("molat-doc-change", onElementDocChange);
      watch(
        () => [props.controller, props.viewOptions, props.docChangeDelay, props.backend] as const,
        ([controller, viewOptions, docChangeDelay, backend]) => {
          void defineElements().then(({ DEFAULT_DOC_CHANGE_DELAY }) => {
            const target = element.value;
            if (!isMounted || !target || controller !== props.controller) return;
            target.docChangeDelay = docChangeDelay ?? DEFAULT_DOC_CHANGE_DELAY;
            target.viewOptions = viewOptions ?? {};
            if (backend !== undefined) (target as { backend?: unknown }).backend = backend;
            target.controller = controller;
          });
        },
        { immediate: true },
      );
    });

    onBeforeUnmount(() => {
      isMounted = false;
      element.value?.removeEventListener("molat-change", onElementChange);
      element.value?.removeEventListener("molat-doc-change", onElementDocChange);
    });

    return () => h("molat-editor", { ref: element });
  },
});
