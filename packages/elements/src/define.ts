// Importing this module registers nothing and touches no DOM, so server-rendered code can import it.
import type * as Elements from "./index.ts";

let elements: Promise<typeof Elements> | undefined;

/** Registers every Molat element, once. Call it in the browser, e.g. from a framework's mount hook. */
export function defineElements(): Promise<typeof Elements> {
  elements ??= import("./index.ts");
  return elements;
}
