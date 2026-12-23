// Shared setup for element tests in happy-dom.
import { settle } from "@ui-sdk/core/testing";
import type { EditorController } from "@molat/engine";

// happy-dom doesn't treat native elements like <button> as :defined, so ui-sdk asks
// customElements.whenDefined("button"), which rejects. Browsers never ask.
const whenDefined = customElements.whenDefined.bind(customElements);
customElements.whenDefined = (name: string) => (name.includes("-") ? whenDefined(name) : new Promise(() => {}));

// happy-dom has no ElementInternals. ui-select is form-associated, so give it the
// few calls it makes; form submission itself isn't under test here.
HTMLElement.prototype.attachInternals ??= function (this: HTMLElement) {
  return {
    form: null,
    labels: [],
    validity: { valid: true },
    validationMessage: "",
    willValidate: false,
    states: new Set<string>(),
    setFormValue() {},
    setValidity() {},
    checkValidity: () => true,
    reportValidity: () => true,
  } as unknown as ElementInternals;
};

export { settle };

/** Puts `html` in the page, gives every Molat element the controller, and waits for ui-sdk to upgrade it. */
export async function mount(html: string, controller: EditorController): Promise<HTMLElement> {
  const root = document.createElement("div");
  root.innerHTML = html;
  document.body.append(root);
  for (const element of root.querySelectorAll<HTMLElement & { controller: EditorController }>("molat-toolbar, molat-bubble-menu, molat-link-popover, molat-comment-popover, molat-comment-panel, molat-slash-menu, molat-emoji-menu, molat-mention-menu, molat-block-menu, molat-math-popover, molat-table-menu, molat-suggestion-card, molat-suggestions-panel")) {
    element.controller = controller;
  }
  await settle();
  return root;
}

export async function cleanup(): Promise<void> {
  document.body.innerHTML = "";
  await settle();
}

export function button(root: ParentNode, name: string): HTMLButtonElement {
  const found = root.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`);
  if (!found) throw new Error(`No button named ${name}`);
  return found;
}

export function isPressed(element: HTMLElement): boolean {
  return element.getAttribute("aria-pressed") === "true";
}
