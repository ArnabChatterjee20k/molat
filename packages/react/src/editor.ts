"use client";
import { createElement, useEffect, useImperativeHandle, useLayoutEffect, useRef, type HTMLAttributes, type ReactElement, type Ref } from "react";
import type { Doc, EditorChange, EditorController } from "@molat/engine";
import type { MolatEditor as MolatEditorElement } from "@molat/elements";
import type { EditorView, ViewOptions } from "@molat/view";
import { defineElements } from "@molat/elements/define";

/** What a ref to `<MolatEditor>` holds. */
export interface MolatEditorHandle {
  /** The `<molat-editor>` element, once mounted. */
  readonly element: MolatEditorElement | null;
  /** The editing view, once the element is registered and has a controller. */
  readonly view: EditorView | null;
  /** Focuses the text box and shows the controller's selection. */
  focus(): void;
}

export interface MolatEditorProps extends Omit<HTMLAttributes<HTMLElement>, "onChange" | "children"> {
  /** The editor to show. A new controller mounts a new view; the same one is never mounted twice. */
  controller: EditorController | null;
  /** Read when the view mounts. Changing it later has no effect until the controller changes. */
  viewOptions?: ViewOptions;
  /** After every transaction. It never re-renders this component or its parent. */
  onChange?: (change: EditorChange) => void;
  /** Opt-in controlled value: the document, once it has stopped changing for `docChangeDelay` ms. */
  onDocChange?: (doc: Doc) => void;
  /** Default 300. */
  docChangeDelay?: number;
  /** Handed to the element's `backend` property untouched, when given (issue #104). */
  backend?: unknown;
  ref?: Ref<MolatEditorHandle>;
}

/**
 * `<molat-editor>` for React. Safe to import from server components and to render on the server:
 * the element registers in the browser, after mount. Event props are read when an event fires,
 * so they're always the latest, and typing never re-renders anything.
 */
export function MolatEditor({ controller, viewOptions, onChange, onDocChange, docChangeDelay, backend, ref, ...attributes }: MolatEditorProps): ReactElement {
  const elementRef = useRef<MolatEditorElement>(null);
  const handlers = useRef({ onChange, onDocChange });
  useLayoutEffect(() => {
    handlers.current = { onChange, onDocChange };
  });

  useImperativeHandle(
    ref,
    () => ({
      get element() {
        return elementRef.current;
      },
      get view() {
        return elementRef.current?.view ?? null;
      },
      focus() {
        elementRef.current?.view?.focus();
      },
    }),
    [],
  );

  useEffect(() => {
    const element = elementRef.current!;
    const onElementChange = (event: CustomEvent<EditorChange>) => handlers.current.onChange?.(event.detail);
    const onElementDocChange = (event: CustomEvent<{ readonly doc: Doc }>) => handlers.current.onDocChange?.(event.detail.doc);
    element.addEventListener("molat-change", onElementChange);
    element.addEventListener("molat-doc-change", onElementDocChange);
    return () => {
      element.removeEventListener("molat-change", onElementChange);
      element.removeEventListener("molat-doc-change", onElementDocChange);
    };
  }, []);

  useEffect(() => {
    let isCurrent = true;
    void defineElements().then(({ DEFAULT_DOC_CHANGE_DELAY }) => {
      const element = elementRef.current;
      if (!isCurrent || !element) return;
      element.docChangeDelay = docChangeDelay ?? DEFAULT_DOC_CHANGE_DELAY;
      element.viewOptions = viewOptions ?? {};
      if (backend !== undefined) (element as { backend?: unknown }).backend = backend;
      element.controller = controller;
    });
    return () => {
      isCurrent = false;
    };
  }, [controller, viewOptions, docChangeDelay, backend]);

  return createElement("molat-editor", { ...attributes, ref: elementRef });
}
