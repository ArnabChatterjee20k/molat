// The fixed parts of every .pptx we write: content types, the presentation, one master, one layout, the themes
// and the notes master. Slides and notes slides are written in export.ts.
import { el, xmlDeclaration } from "../xml.ts";

export const ns = {
  p: "http://schemas.openxmlformats.org/presentationml/2006/main",
  a: "http://schemas.openxmlformats.org/drawingml/2006/main",
  r: "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
  rel: "http://schemas.openxmlformats.org/package/2006/relationships",
  ct: "http://schemas.openxmlformats.org/package/2006/content-types",
} as const;

const officeRel = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
export const relTypes = {
  officeDocument: `${officeRel}/officeDocument`,
  slide: `${officeRel}/slide`,
  slideMaster: `${officeRel}/slideMaster`,
  slideLayout: `${officeRel}/slideLayout`,
  notesMaster: `${officeRel}/notesMaster`,
  notesSlide: `${officeRel}/notesSlide`,
  theme: `${officeRel}/theme`,
  hyperlink: `${officeRel}/hyperlink`,
  image: `${officeRel}/image`,
} as const;

/** A 16:9 slide, 13.333 × 7.5 inches, in English Metric Units. */
export const slideSize = { cx: 12192000, cy: 6858000 } as const;
/** A portrait notes page, 7.5 × 10 inches. */
export const notesSize = { cx: 6858000, cy: 9144000 } as const;

/** Where the title and the content sit on a slide. */
export const frames = {
  title: { x: 609600, y: 365125, cx: 10972800, cy: 1097280 },
  body: { x: 609600, y: 1600200, cx: 10972800, cy: 4754880 },
  /** The content area of a slide without a title. */
  untitledBody: { x: 609600, y: 609600, cx: 10972800, cy: 5638800 },
  notesImage: { x: 685800, y: 685800, cx: 5486400, cy: 3086100 },
  notesBody: { x: 685800, y: 4114800, cx: 5486400, cy: 4114800 },
} as const;

export interface Frame {
  readonly x: number;
  readonly y: number;
  readonly cx: number;
  readonly cy: number;
}

export function xfrmXml(frame: Frame): string {
  return el("a:xfrm", undefined, el("a:off", { x: frame.x, y: frame.y }) + el("a:ext", { cx: frame.cx, cy: frame.cy }));
}

const pml = "application/vnd.openxmlformats-officedocument.presentationml";

export function contentTypesXml(slideCount: number, notesSlideNumbers: readonly number[], mediaTypes: ReadonlyMap<string, string>): string {
  let defaults =
    el("Default", { Extension: "rels", ContentType: "application/vnd.openxmlformats-package.relationships+xml" }) +
    el("Default", { Extension: "xml", ContentType: "application/xml" });
  for (const [extension, mime] of mediaTypes) defaults += el("Default", { Extension: extension, ContentType: mime });
  let overrides =
    el("Override", { PartName: "/ppt/presentation.xml", ContentType: `${pml}.presentation.main+xml` }) +
    el("Override", { PartName: "/ppt/slideMasters/slideMaster1.xml", ContentType: `${pml}.slideMaster+xml` }) +
    el("Override", { PartName: "/ppt/slideLayouts/slideLayout1.xml", ContentType: `${pml}.slideLayout+xml` }) +
    el("Override", { PartName: "/ppt/notesMasters/notesMaster1.xml", ContentType: `${pml}.notesMaster+xml` }) +
    el("Override", { PartName: "/ppt/theme/theme1.xml", ContentType: "application/vnd.openxmlformats-officedocument.theme+xml" }) +
    el("Override", { PartName: "/ppt/theme/theme2.xml", ContentType: "application/vnd.openxmlformats-officedocument.theme+xml" });
  for (let n = 1; n <= slideCount; n++) overrides += el("Override", { PartName: `/ppt/slides/slide${n}.xml`, ContentType: `${pml}.slide+xml` });
  for (const n of notesSlideNumbers) overrides += el("Override", { PartName: `/ppt/notesSlides/notesSlide${n}.xml`, ContentType: `${pml}.notesSlide+xml` });
  return xmlDeclaration + el("Types", { xmlns: ns.ct }, defaults + overrides);
}

const rootNamespaces = { "xmlns:a": ns.a, "xmlns:r": ns.r, "xmlns:p": ns.p };

/** The presentation part. Relationships: rId1 the master, rId2 the notes master, rId3 the theme, slides from rId4. */
export function presentationXml(slideCount: number): string {
  let slideIds = "";
  for (let n = 1; n <= slideCount; n++) slideIds += el("p:sldId", { id: 255 + n, "r:id": `rId${n + 3}` });
  return (
    xmlDeclaration +
    el(
      "p:presentation",
      { ...rootNamespaces, saveSubsetFonts: 1 },
      el("p:sldMasterIdLst", undefined, el("p:sldMasterId", { id: 2147483648, "r:id": "rId1" })) +
        el("p:notesMasterIdLst", undefined, el("p:notesMasterId", { "r:id": "rId2" })) +
        el("p:sldIdLst", undefined, slideIds) +
        el("p:sldSz", { cx: slideSize.cx, cy: slideSize.cy }) +
        el("p:notesSz", { cx: notesSize.cx, cy: notesSize.cy }),
    )
  );
}

const emptyGroup =
  el("p:nvGrpSpPr", undefined, el("p:cNvPr", { id: 1, name: "" }) + el("p:cNvGrpSpPr") + el("p:nvPr")) +
  el("p:grpSpPr", undefined, el("a:xfrm", undefined, el("a:off", { x: 0, y: 0 }) + el("a:ext", { cx: 0, cy: 0 }) + el("a:chOff", { x: 0, y: 0 }) + el("a:chExt", { cx: 0, cy: 0 })));

/** A placeholder shape for a master or layout: where text of that kind goes. */
function placeholderXml(id: number, name: string, ph: Record<string, string | number>, frame: Frame, bodyPr: string): string {
  return el(
    "p:sp",
    undefined,
    el("p:nvSpPr", undefined, el("p:cNvPr", { id, name }) + el("p:cNvSpPr", undefined, el("a:spLocks", { noGrp: 1 })) + el("p:nvPr", undefined, el("p:ph", ph))) +
      el("p:spPr", undefined, xfrmXml(frame)) +
      el("p:txBody", undefined, bodyPr + el("a:lstStyle") + el("a:p", undefined, el("a:endParaRPr", { lang: "en-US" }))),
  );
}

const clrMap = {
  bg1: "lt1",
  tx1: "dk1",
  bg2: "lt2",
  tx2: "dk2",
  accent1: "accent1",
  accent2: "accent2",
  accent3: "accent3",
  accent4: "accent4",
  accent5: "accent5",
  accent6: "accent6",
  hlink: "hlink",
  folHlink: "folHlink",
};

function levelStyle(level: number, size: number, isBold: boolean): string {
  return el(
    `a:lvl${level}pPr`,
    { algn: "l" },
    el("a:defRPr", { sz: size, b: isBold ? 1 : undefined }, el("a:solidFill", undefined, el("a:schemeClr", { val: "tx1" })) + el("a:latin", { typeface: "+mn-lt" })),
  );
}

export function slideMasterXml(): string {
  const tree =
    emptyGroup +
    placeholderXml(2, "Title Placeholder 1", { type: "title" }, frames.title, el("a:bodyPr", { anchor: "b" }, el("a:normAutofit"))) +
    placeholderXml(3, "Text Placeholder 2", { type: "body", idx: 1 }, frames.body, el("a:bodyPr", undefined, el("a:normAutofit")));
  const txStyles = el(
    "p:txStyles",
    undefined,
    el("p:titleStyle", undefined, levelStyle(1, 4000, true)) + el("p:bodyStyle", undefined, levelStyle(1, 2400, false)) + el("p:otherStyle", undefined, levelStyle(1, 1800, false)),
  );
  return (
    xmlDeclaration +
    el(
      "p:sldMaster",
      rootNamespaces,
      el("p:cSld", undefined, el("p:bg", undefined, el("p:bgRef", { idx: 1001 }, el("a:schemeClr", { val: "bg1" }))) + el("p:spTree", undefined, tree)) +
        el("p:clrMap", clrMap) +
        el("p:sldLayoutIdLst", undefined, el("p:sldLayoutId", { id: 2147483649, "r:id": "rId1" })) +
        txStyles,
    )
  );
}

/** One layout, "Title Only": a title placeholder. Content is written as its own shapes on each slide. */
export function slideLayoutXml(): string {
  const tree = emptyGroup + placeholderXml(2, "Title 1", { type: "title" }, frames.title, el("a:bodyPr"));
  return (
    xmlDeclaration +
    el(
      "p:sldLayout",
      { ...rootNamespaces, type: "titleOnly", preserve: 1 },
      el("p:cSld", { name: "Title Only" }, el("p:spTree", undefined, tree)) + el("p:clrMapOvr", undefined, el("a:masterClrMapping")),
    )
  );
}

export function notesMasterXml(): string {
  const tree =
    emptyGroup +
    el(
      "p:sp",
      undefined,
      el("p:nvSpPr", undefined, el("p:cNvPr", { id: 2, name: "Slide Image Placeholder 1" }) + el("p:cNvSpPr", undefined, el("a:spLocks", { noGrp: 1, noRot: 1, noChangeAspect: 1 })) + el("p:nvPr", undefined, el("p:ph", { type: "sldImg", idx: 2 }))) +
        el("p:spPr", undefined, xfrmXml(frames.notesImage) + el("a:prstGeom", { prst: "rect" }, el("a:avLst")) + el("a:noFill") + el("a:ln", { w: 12700 }, el("a:solidFill", undefined, el("a:prstClr", { val: "black" })))),
    ) +
    placeholderXml(3, "Notes Placeholder 2", { type: "body", sz: "quarter", idx: 3 }, frames.notesBody, el("a:bodyPr"));
  return (
    xmlDeclaration +
    el(
      "p:notesMaster",
      rootNamespaces,
      el("p:cSld", undefined, el("p:bg", undefined, el("p:bgRef", { idx: 1001 }, el("a:schemeClr", { val: "bg1" }))) + el("p:spTree", undefined, tree)) +
        el("p:clrMap", clrMap) +
        el("p:notesStyle", undefined, levelStyle(1, 1200, false)),
    )
  );
}

/** A complete theme: colours, fonts and the three-entry style lists every theme must have. */
export function themeXml(name: string): string {
  const srgb = (value: string) => el("a:srgbClr", { val: value });
  const colors =
    el("a:dk1", undefined, el("a:sysClr", { val: "windowText", lastClr: "000000" })) +
    el("a:lt1", undefined, el("a:sysClr", { val: "window", lastClr: "FFFFFF" })) +
    el("a:dk2", undefined, srgb("1F2937")) +
    el("a:lt2", undefined, srgb("F3F4F6")) +
    el("a:accent1", undefined, srgb("2563EB")) +
    el("a:accent2", undefined, srgb("DB2777")) +
    el("a:accent3", undefined, srgb("059669")) +
    el("a:accent4", undefined, srgb("D97706")) +
    el("a:accent5", undefined, srgb("7C3AED")) +
    el("a:accent6", undefined, srgb("0891B2")) +
    el("a:hlink", undefined, srgb("2563EB")) +
    el("a:folHlink", undefined, srgb("7C3AED"));
  const fontSet = (latin: string) => el("a:latin", { typeface: latin }) + el("a:ea", { typeface: "" }) + el("a:cs", { typeface: "" });
  const fonts = el("a:majorFont", undefined, fontSet("Calibri")) + el("a:minorFont", undefined, fontSet("Calibri"));
  const phFill = el("a:solidFill", undefined, el("a:schemeClr", { val: "phClr" }));
  const line = (w: number) => el("a:ln", { w, cap: "flat", cmpd: "sng", algn: "ctr" }, phFill + el("a:prstDash", { val: "solid" }));
  const effect = el("a:effectStyle", undefined, el("a:effectLst"));
  const format =
    el("a:fillStyleLst", undefined, phFill + phFill + phFill) +
    el("a:lnStyleLst", undefined, line(6350) + line(12700) + line(19050)) +
    el("a:effectStyleLst", undefined, effect + effect + effect) +
    el("a:bgFillStyleLst", undefined, phFill + phFill + phFill);
  return (
    xmlDeclaration +
    el(
      "a:theme",
      { "xmlns:a": ns.a, name },
      el(
        "a:themeElements",
        undefined,
        el("a:clrScheme", { name: "Molat" }, colors) + el("a:fontScheme", { name: "Molat" }, fonts) + el("a:fmtScheme", { name: "Molat" }, format),
      ),
    )
  );
}

export { relationshipsXml, type Relationship } from "../docx/parts.ts";
