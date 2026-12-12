import { defineComponent, h, onBeforeUnmount, onMounted, shallowRef, watch, type PropType } from "vue";
import type { EditorController } from "@molat/engine";
import { defineElements } from "@molat/elements/define";

/** A component that renders `tag` and hands it the controller once the element is registered. */
function chromeComponent(tag: string, name: string) {
  return defineComponent({
    name,
    props: {
      controller: { type: Object as PropType<EditorController | null>, default: null },
    },
    setup(props, { expose }) {
      const element = shallowRef<(HTMLElement & { controller: EditorController | null }) | null>(null);
      let isMounted = false;
      expose({
        get element() {
          return element.value;
        },
      });
      onMounted(() => {
        isMounted = true;
        watch(
          () => props.controller,
          (controller) => {
            void defineElements().then(() => {
              if (isMounted && element.value && controller === props.controller) element.value.controller = controller;
            });
          },
          { immediate: true },
        );
      });
      onBeforeUnmount(() => {
        isMounted = false;
      });
      return () => h(tag, { ref: element });
    },
  });
}

/** `link-popover="id"` names the `<molat-link-popover>` the link button opens. */
export const MolatToolbar = chromeComponent("molat-toolbar", "MolatToolbar");
export const MolatBubbleMenu = chromeComponent("molat-bubble-menu", "MolatBubbleMenu");
export const MolatLinkPopover = chromeComponent("molat-link-popover", "MolatLinkPopover");
/** `surface="id"` names the element people type in: a `<MolatEditor>`'s id works. */
export const MolatSlashMenu = chromeComponent("molat-slash-menu", "MolatSlashMenu");
