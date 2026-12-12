// What the element and framework tests share: a controller that counts its subscribers, and typing
// into a mounted editor the way a browser does (one beforeinput per character).
import { FakeController, paragraphs } from "../packages/view/test/fake-controller.ts";

export { docText } from "../packages/view/test/fake-controller.ts";

export interface CountedController {
  readonly controller: FakeController;
  /** Subscriptions made and not yet undone: listeners an unmounted editor would leak. */
  activeSubscriptions(): number;
  /** Every subscription ever made: a view and an element subscribe once each per mount. */
  subscriptionsMade(): number;
}

/** A fake controller over one paragraph of `text`, caret at its end. */
export function countedController(text = ""): CountedController {
  const controller = new FakeController(paragraphs(text), {
    kind: "text",
    anchor: { blockId: "p1", offset: text.length },
    head: { blockId: "p1", offset: text.length },
  });
  let active = 0;
  let made = 0;
  const subscribe = controller.subscribe.bind(controller);
  controller.subscribe = (listener) => {
    active++;
    made++;
    const unsubscribe = subscribe(listener);
    let isSubscribed = true;
    return () => {
      if (isSubscribed) active--;
      isSubscribed = false;
      unsubscribe();
    };
  };
  return { controller, activeSubscriptions: () => active, subscriptionsMade: () => made };
}

/** Types `text` into the editing surface inside `editor`, one character at a time. */
export function typeInto(editor: Element, text: string): void {
  const surface = editor.querySelector<HTMLElement>(".molat-editor-surface");
  if (!surface) throw new Error("no editing surface: the view isn't mounted");
  for (const data of text) {
    surface.dispatchEvent(new InputEvent("beforeinput", { inputType: "insertText", data, bubbles: true, cancelable: true }));
  }
}

/** Waits until `check` passes, for work the adapters do after a dynamic import. */
export async function eventually(check: () => void, timeoutMs = 10_000): Promise<void> {
  const start = Date.now();
  for (;;) {
    try {
      check();
      return;
    } catch (error) {
      if (Date.now() - start > timeoutMs) throw error;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }
}

/** Counts the `molat-*` listeners each element holds: added and not yet removed. */
export function watchEditorListeners(): { on(element: EventTarget): number; restore(): void } {
  const held = new Map<EventTarget, Set<string>>();
  const ids = new WeakMap<object, number>();
  let lastId = 0;
  const keyOf = (type: string, listener: unknown) => {
    if (typeof listener !== "object" && typeof listener !== "function") return `${type}:none`;
    if (listener === null) return `${type}:none`;
    if (!ids.has(listener)) ids.set(listener, ++lastId);
    return `${type}:${ids.get(listener)}`;
  };
  const prototype = HTMLElement.prototype;
  const add = prototype.addEventListener;
  const remove = prototype.removeEventListener;
  prototype.addEventListener = function (this: HTMLElement, type: string, ...rest: [EventListenerOrEventListenerObject, (boolean | AddEventListenerOptions)?]) {
    if (type.startsWith("molat-")) {
      if (!held.has(this)) held.set(this, new Set());
      held.get(this)!.add(keyOf(type, rest[0]));
    }
    add.call(this, type, ...rest);
  };
  prototype.removeEventListener = function (this: HTMLElement, type: string, ...rest: [EventListenerOrEventListenerObject, (boolean | EventListenerOptions)?]) {
    if (type.startsWith("molat-")) held.get(this)?.delete(keyOf(type, rest[0]));
    remove.call(this, type, ...rest);
  };
  return {
    on: (element) => held.get(element)?.size ?? 0,
    restore() {
      prototype.addEventListener = add;
      prototype.removeEventListener = remove;
    },
  };
}
