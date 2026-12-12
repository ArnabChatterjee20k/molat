"use client";
// A client component: importing the elements here also runs during server rendering, where it
// registers nothing. In the browser it registers <molat-editor> before hydration.
import "@molat/elements";

export function Editor() {
  // A real app sets editor.doc in a ref callback, or renders a value attribute (see docs/frameworks.md).
  return <molat-editor id="notes" aria-label="Notes" />;
}
