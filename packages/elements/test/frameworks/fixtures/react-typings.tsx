// Type checks only (tsc, not vitest): what the React typings accept and reject.
import type {} from "@molat/elements/react";
import type { Doc, EditorController } from "@molat/engine";
import type { StreamSession } from "@molat/format";

declare const controller: EditorController;
declare const doc: Doc;
declare const session: StreamSession;

export const accepted = [
  <molat-editor controller={controller} docChangeDelay={200} onmolat-change={(event) => event.detail.docChanged} />,
  <molat-editor onmolat-doc-change={(event) => event.detail.doc.blocks} doc-change-delay="200" className="doc" />,
  <molat-toolbar controller={controller} link-popover="links" />,
  <molat-slash-menu controller={controller} surface="notes" />,
  <molat-emoji-menu controller={controller} surface="notes" />,
  <molat-mention-menu controller={controller} surface="notes" people={[{ id: "ana", label: "Ana" }]} />,
  <molat-mention-menu people={async (query, { signal }) => (signal.aborted ? [] : [{ id: query, label: query }])} />,
  <molat-editor ref={(editor) => void editor?.view?.focus()} />,
  <molat-editor doc={doc} onmolat-error={(event) => event.detail.code} />,
  <molat-editor value="" />,
  <molat-presentation controller={controller} heading-level={2} notes-type="notes" presenter-channel="talk" deep-link theme="dark" />,
  <molat-presentation onslidechange={(event) => event.detail.slide.id + event.detail.index + event.detail.via} onpresentationclose={(event) => event.type} />,
  <molat-presentation ref={(presentation) => presentation?.open(0)} />,
  <molat-stream-status controller={controller} session={session} />,
  <molat-stream-status session={null} ref={(status) => void status?.session?.cancel()} />,
];

export const rejected = [
  // @ts-expect-error a controller is an EditorController, not a string
  <molat-editor controller="nope" />,
  // @ts-expect-error molat-change carries an EditorChange, which has no `nope`
  <molat-editor onmolat-change={(event) => event.detail.nope} />,
  // @ts-expect-error the toolbar has no surface
  <molat-toolbar surface="notes" />,
  // @ts-expect-error a person needs a label
  <molat-mention-menu people={[{ id: "ana" }]} />,
  // @ts-expect-error a doc is a Doc, not a string (that is `value`)
  <molat-editor doc="nope" />,
  // @ts-expect-error a value is Molat JSON as a string
  <molat-editor value={doc} />,
  // @ts-expect-error molat-error carries { code, message }
  <molat-editor onmolat-error={(event) => event.detail.nope} />,
  // @ts-expect-error slidechange carries { index, slide, via }
  <molat-presentation onslidechange={(event) => event.detail.nope} />,
  // @ts-expect-error a presentation's controller is an EditorController, not a string
  <molat-presentation controller="nope" />,
  // @ts-expect-error a session comes from startStreamSession, not a string
  <molat-stream-status session="nope" />,
];
