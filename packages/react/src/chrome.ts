"use client";
import { createElement, useEffect, useImperativeHandle, useRef, type FunctionComponent, type HTMLAttributes, type Ref } from "react";
import type { EditorController } from "@molat/engine";
import type { MolatBubbleMenu as BubbleMenuElement, MolatLinkPopover as LinkPopoverElement, MolatSlashMenu as SlashMenuElement, MolatToolbar as ToolbarElement } from "@molat/elements";
import { defineElements } from "@molat/elements/define";

/** Props every editor chrome component takes: the controller it reflects, and a ref to its element. */
export interface ChromeProps<E extends HTMLElement> extends Omit<HTMLAttributes<HTMLElement>, "children"> {
  controller: EditorController | null;
  ref?: Ref<E | null>;
}

/** A component that renders `tag` and hands it the controller once the element is registered. */
function chromeComponent<E extends HTMLElement & { controller: EditorController | null }, P extends object = object>(tag: string, displayName: string) {
  function Chrome({ controller, ref, ...attributes }: ChromeProps<E> & P) {
    const elementRef = useRef<E>(null);
    useImperativeHandle<E | null, E | null>(ref, () => elementRef.current, []);
    useEffect(() => {
      let isCurrent = true;
      void defineElements().then(() => {
        if (isCurrent && elementRef.current) elementRef.current.controller = controller;
      });
      return () => {
        isCurrent = false;
      };
    }, [controller]);
    return createElement(tag, { ...attributes, ref: elementRef });
  }
  Chrome.displayName = displayName;
  return Chrome as FunctionComponent<ChromeProps<E> & P>;
}

/** Names the `<molat-link-popover>` (by id) that the link button opens. */
interface LinkPopoverTarget {
  "link-popover"?: string;
}

export const MolatToolbar = chromeComponent<ToolbarElement, LinkPopoverTarget>("molat-toolbar", "MolatToolbar");
export const MolatBubbleMenu = chromeComponent<BubbleMenuElement, LinkPopoverTarget>("molat-bubble-menu", "MolatBubbleMenu");
export const MolatLinkPopover = chromeComponent<LinkPopoverElement>("molat-link-popover", "MolatLinkPopover");
/** `surface` is the id of the element people type in: a `<MolatEditor>`'s id works. */
export const MolatSlashMenu = chromeComponent<SlashMenuElement, { surface?: string }>("molat-slash-menu", "MolatSlashMenu");
