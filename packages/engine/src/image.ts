// Images: how one sits in the text column, and the line under it.
import type { Attrs } from "./model.ts";

/** Where an image can sit in the text column, and what each place is called on screen. */
export const imageAligns = Object.freeze({ left: "Left", center: "Center", right: "Right" });
export type ImageAlign = keyof typeof imageAligns;

/** The place an image was given, or undefined when it has none, or one from a newer version. */
export function imageAlign(attrs: Attrs | undefined): ImageAlign | undefined {
  const align = attrs && Object.hasOwn(attrs, "align") ? attrs.align : undefined;
  return typeof align === "string" && Object.hasOwn(imageAligns, align) ? (align as ImageAlign) : undefined;
}

/** The caption shown under an image, or "" without one. */
export function imageCaption(attrs: Attrs | undefined): string {
  const caption = attrs && Object.hasOwn(attrs, "caption") ? attrs.caption : undefined;
  return typeof caption === "string" ? caption.trim() : "";
}
