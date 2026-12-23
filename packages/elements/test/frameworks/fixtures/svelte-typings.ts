// Type checks only (svelte-check and tsc, not vitest): what the Svelte typings reject. If they
// degraded to `any`, every @ts-expect-error below would be unused and fail the check.
import type {} from "@molat/elements/svelte";
import type { SvelteHTMLElements } from "svelte/elements";
import type { Doc, EditorController } from "@molat/engine";
import type { StreamSession } from "@molat/format";

type EditorProps = SvelteHTMLElements["molat-editor"];
type PresentationProps = SvelteHTMLElements["molat-presentation"];
declare const controller: EditorController;
declare const doc: Doc;
declare const session: StreamSession;

export const accepted: EditorProps = { controller, docChangeDelay: 200, "onmolat-change": (event) => event.detail.docChanged };
export const acceptedDoc: EditorProps = { doc, value: "", "onmolat-error": (event) => event.detail.code };

// @ts-expect-error a controller is an EditorController, not a string
export const wrongController: EditorProps = { controller: "nope" };
// @ts-expect-error docChangeDelay is a number
export const wrongDelay: EditorProps = { docChangeDelay: "slow" };
export const wrongDetail: EditorProps = {
  // @ts-expect-error molat-change's detail is an EditorChange, which has no `nope`
  "onmolat-change": (event) => event.detail.nope,
};
export const wrongDocDetail: EditorProps = {
  // @ts-expect-error molat-doc-change's detail is { doc }
  "onmolat-doc-change": (event) => event.detail.controller,
};
// @ts-expect-error a doc is a Doc, not a string (that is `value`)
export const wrongDoc: EditorProps = { doc: "nope" };
// @ts-expect-error a value is Molat JSON as a string
export const wrongValue: EditorProps = { value: doc };
export const wrongErrorDetail: EditorProps = {
  // @ts-expect-error molat-error's detail is { code, message }
  "onmolat-error": (event) => event.detail.nope,
};

export const acceptedPresentation: PresentationProps = {
  controller,
  "heading-level": 2,
  "presenter-channel": "talk",
  onslidechange: (event) => event.detail.slide.id,
  onpresentationclose: (event) => event.type,
};
export const wrongSlideDetail: PresentationProps = {
  // @ts-expect-error slidechange's detail is { index, slide, via }
  onslidechange: (event) => event.detail.nope,
};
// @ts-expect-error a presentation's controller is an EditorController, not a string
export const wrongPresentationController: PresentationProps = { controller: "nope" };

type StreamStatusProps = SvelteHTMLElements["molat-stream-status"];
export const acceptedStreamStatus: StreamStatusProps = { controller, session };
// @ts-expect-error a session comes from startStreamSession, not a string
export const wrongSession: StreamStatusProps = { session: "nope" };
