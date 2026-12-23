// Controls inside a slide (a link, or what an app's own block draws): they keep their own clicks and keys, and the deck
// doesn't act on them. A control in a block's shadow root is found through the event's path.

const FIELD = "input, select, textarea, [contenteditable]:not([contenteditable=false])";
const PRESSED = "a[href], button, summary";
const CONTROL = `${FIELD}, ${PRESSED}, label, video, audio`;

function isIn(event: Event, selector: string): boolean {
  const first = event.composedPath()[0] ?? event.target;
  let element = first instanceof Element ? first : null;
  while (element) {
    if (element.closest(selector)) return true;
    const root = element.getRootNode();
    element = root instanceof ShadowRoot ? root.host : null;
  }
  return false;
}

/** Whether a click belongs to a link or control, so it doesn't change the slide. */
export function isOnControl(event: Event): boolean {
  return isIn(event, CONTROL);
}

/** Whether a key belongs to what has the focus: every key in a field, Enter and Space on a link or button. */
export function isKeyOfControl(event: KeyboardEvent): boolean {
  return isIn(event, FIELD) || ((event.key === "Enter" || event.key === " ") && isIn(event, PRESSED));
}
