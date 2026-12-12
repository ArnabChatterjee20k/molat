// Importing this module registers nothing and touches no DOM, so server-rendered code can import it.
import type * as Elements from "./index.ts";

let elements: Promise<typeof Elements> | undefined;

/**
 * Registers every Molat element, once, in the browser. Svelte, Vue `.prop` and plain scripts may set
 * properties on a tag before this resolves: the elements pick them up. React 19 can't (it sets an
 * attribute on a tag that isn't defined yet), so in React render the tag once this has resolved.
 */
export function defineElements(): Promise<typeof Elements> {
  elements ??= import("./index.ts").catch((error: unknown) => {
    elements = undefined; // let the next call try again, e.g. after a failed chunk load
    throw error;
  });
  return elements;
}
