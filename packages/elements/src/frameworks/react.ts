// Types `<molat-editor>` and the other Molat elements in TSX, the way React 19 handles custom
// elements: props are set as properties, and `onmolat-change` listens for `molat-change`.
// Types only. Use it with: import type {} from "@molat/elements/react";
import type { HTMLAttributes, Key, Ref } from "react";
import type { EventProps, MolatElements } from "./element-props.ts";

type ElementProps<Tag extends keyof MolatElements> = Omit<HTMLAttributes<MolatElements[Tag]["element"]>, keyof MolatElements[Tag]["props"]> &
  MolatElements[Tag]["props"] &
  EventProps<MolatElements[Tag]["events"]> & {
    ref?: Ref<MolatElements[Tag]["element"]>;
    key?: Key | null;
  };

declare module "react" {
  namespace JSX {
    interface IntrinsicElements {
      "molat-editor": ElementProps<"molat-editor">;
      "molat-toolbar": ElementProps<"molat-toolbar">;
      "molat-bubble-menu": ElementProps<"molat-bubble-menu">;
      "molat-find-bar": ElementProps<"molat-find-bar">;
      "molat-link-popover": ElementProps<"molat-link-popover">;
      "molat-comment-popover": ElementProps<"molat-comment-popover">;
      "molat-comment-panel": ElementProps<"molat-comment-panel">;
      "molat-slash-menu": ElementProps<"molat-slash-menu">;
      "molat-emoji-menu": ElementProps<"molat-emoji-menu">;
      "molat-mention-menu": ElementProps<"molat-mention-menu">;
      "molat-block-menu": ElementProps<"molat-block-menu">;
      "molat-math-popover": ElementProps<"molat-math-popover">;
      "molat-table-menu": ElementProps<"molat-table-menu">;
      "molat-stream-status": ElementProps<"molat-stream-status">;
      "molat-presentation": ElementProps<"molat-presentation">;
    }
  }
}

export {};
