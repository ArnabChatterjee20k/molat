// What the framework adapter tests share: a controller that counts its subscribers, and typing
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

/** Counts `molat-*` listeners added to and not yet removed from each element. */
export function watchEditorListeners(): { on(element: EventTarget): number; restore(): void } {
  const counts = new Map<EventTarget, number>();
  const prototype = HTMLElement.prototype;
  const add = prototype.addEventListener;
  const remove = prototype.removeEventListener;
  const count = (element: EventTarget, type: string, by: number) => {
    if (type.startsWith("molat-")) counts.set(element, (counts.get(element) ?? 0) + by);
  };
  prototype.addEventListener = function (this: HTMLElement, type: string, ...rest: [EventListenerOrEventListenerObject, (boolean | AddEventListenerOptions)?]) {
    count(this, type, 1);
    add.call(this, type, ...rest);
  };
  prototype.removeEventListener = function (this: HTMLElement, type: string, ...rest: [EventListenerOrEventListenerObject, (boolean | EventListenerOptions)?]) {
    count(this, type, -1);
    remove.call(this, type, ...rest);
  };
  return {
    on: (element) => counts.get(element) ?? 0,
    restore() {
      prototype.addEventListener = add;
      prototype.removeEventListener = remove;
    },
  };
}
