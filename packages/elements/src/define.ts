// Importing this module registers nothing and touches no DOM, so server-rendered code can import it.
import type * as Elements from "./index.ts";

let elements: Promise<typeof Elements> | undefined;

/** Registers every Molat element, once. Call it in the browser, e.g. from a framework's mount hook. */
export function defineElements(): Promise<typeof Elements> {
  elements ??= import("./index.ts").catch((error: unknown) => {
    elements = undefined; // let the next call try again, e.g. after a failed chunk load
    throw error;
  });
  return elements;
}
