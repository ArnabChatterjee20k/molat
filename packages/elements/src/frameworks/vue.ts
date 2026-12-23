// Types `<molat-editor>` and the other Molat elements in Vue templates (Volar / vue-tsc):
// `:controller` is set as a property, and `@molat-change` listens for `molat-change`.
// Types only. Use it with: import type {} from "@molat/elements/vue";
// Vue also needs to know these tags aren't Vue components: compilerOptions.isCustomElement
// = (tag) => tag.startsWith("molat-").
import type { DefineComponent } from "vue";
import type { MolatElements } from "./element-props.ts";

type EmitHandlers<Events> = { [Name in keyof Events & string]: (event: Events[Name]) => void };

type ElementComponent<Tag extends keyof MolatElements> = DefineComponent<
  MolatElements[Tag]["props"],
  {},
  {},
  {},
  {},
  {},
  {},
  EmitHandlers<MolatElements[Tag]["events"]>
>;

declare module "vue" {
  interface GlobalComponents {
    "molat-editor": ElementComponent<"molat-editor">;
    "molat-toolbar": ElementComponent<"molat-toolbar">;
    "molat-bubble-menu": ElementComponent<"molat-bubble-menu">;
    "molat-find-bar": ElementComponent<"molat-find-bar">;
    "molat-link-popover": ElementComponent<"molat-link-popover">;
    "molat-comment-popover": ElementComponent<"molat-comment-popover">;
    "molat-comment-panel": ElementComponent<"molat-comment-panel">;
    "molat-slash-menu": ElementComponent<"molat-slash-menu">;
    "molat-emoji-menu": ElementComponent<"molat-emoji-menu">;
    "molat-mention-menu": ElementComponent<"molat-mention-menu">;
    "molat-block-menu": ElementComponent<"molat-block-menu">;
    "molat-math-popover": ElementComponent<"molat-math-popover">;
    "molat-table-menu": ElementComponent<"molat-table-menu">;
    "molat-stream-status": ElementComponent<"molat-stream-status">;
    "molat-presentation": ElementComponent<"molat-presentation">;
  }
}

export {};
