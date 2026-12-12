"use client";
// A client component: importing the elements here also runs during server rendering, where it
// registers nothing. In the browser it registers <molat-editor> before hydration.
import "@molat/elements";

export function Editor() {
  return (
    <molat-editor
      id="notes"
      aria-label="Notes"
      ref={(editor) => {
        // A real app sets editor.controller here (React 19 doesn't set properties on hydration).
        if (editor) editor.dataset.hydrated = "true";
      }}
    />
  );
}
