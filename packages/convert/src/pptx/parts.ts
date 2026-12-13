// The fixed parts of a .pptx package (PresentationML, ECMA-376 transitional): one slide master, one
// layout, a theme, the notes master, and the content types and relationships that tie them together.
import { el, xmlDeclaration } from "../xml.ts";

export const ns = {
  a: "http://schemas.openxmlformats.org/drawingml/2006/main",
  r: "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
  p: "http://schemas.openxmlformats.org/presentationml/2006/main",
  rel: "http://schemas.openxmlformats.org/package/2006/relationships",
  ct: "http://schemas.openxmlformats.org/package/2006/content-types",
} as const;

const officeRel = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

export const relTypes = {
  officeDocument: `${officeRel}/officeDocument`,
  slideMaster: `${officeRel}/slideMaster`,
  slideLayout: `${officeRel}/slideLayout`,
  slide: `${officeRel}/slide`,
  notesMaster: `${officeRel}/notesMaster`,
  notesSlide: `${officeRel}/notesSlide`,
  theme: `${officeRel}/theme`,
  presProps: `${officeRel}/presProps`,
  viewProps: `${officeRel}/viewProps`,
  tableStyles: `${officeRel}/tableStyles`,
  image: `${officeRel}/image`,
  hyperlink: `${officeRel}/hyperlink`,
} as const;

/** 16:9 at 13.333 × 7.5 inches, in EMU. */
export const slideWidth = 12192000;
export const slideHeight = 6858000;
export const notesWidth = 6858000;
export const notesHeight = 9144000;

/** Where the title and the body sit on a slide, in EMU. */
export const titleBox = { x: 838200, y: 365125, cx: 10515600, cy: 1325563 } as const;
export const bodyBox = { x: 838200, y: 1825625, cx: 10515600, cy: 4351338 } as const;

export interface Relationship {
  readonly id: string;
  readonly type: string;
  readonly target: string;
  readonly isExternal?: boolean;
}

export function relationshipsXml(relationships: readonly Relationship[]): string {
  const items = relationships
    .map((rel) => el("Relationship", { Id: rel.id, Type: rel.type, Target: rel.target, TargetMode: rel.isExternal ? "External" : undefined }))
    .join("");
  return xmlDeclaration + el("Relationships", { xmlns: ns.rel }, items);
}

const pml = "application/vnd.openxmlformats-officedocument.presentationml";

export function contentTypesXml(slideCount: number, notesSlides: readonly number[], mediaExtensions: ReadonlyMap<string, string>): string {
  const defaults = [
    el("Default", { Extension: "rels", ContentType: "application/vnd.openxmlformats-package.relationships+xml" }),
    el("Default", { Extension: "xml", ContentType: "application/xml" }),
    ...[...mediaExtensions].map(([extension, mime]) => el("Default", { Extension: extension, ContentType: mime })),
  ];
  const override = (part: string, type: string) => el("Override", { PartName: part, ContentType: type });
  const overrides = [
    override("/ppt/presentation.xml", `${pml}.presentation.main+xml`),
    override("/ppt/presProps.xml", `${pml}.presProps+xml`),
    override("/ppt/viewProps.xml", `${pml}.viewProps+xml`),
    override("/ppt/tableStyles.xml", `${pml}.tableStyles+xml`),
    override("/ppt/slideMasters/slideMaster1.xml", `${pml}.slideMaster+xml`),
    override("/ppt/slideLayouts/slideLayout1.xml", `${pml}.slideLayout+xml`),
    override("/ppt/theme/theme1.xml", "application/vnd.openxmlformats-officedocument.theme+xml"),
  ];
  for (let n = 1; n <= slideCount; n++) overrides.push(override(`/ppt/slides/slide${n}.xml`, `${pml}.slide+xml`));
  if (notesSlides.length > 0) {
    overrides.push(override("/ppt/notesMasters/notesMaster1.xml", `${pml}.notesMaster+xml`));
    overrides.push(override("/ppt/theme/theme2.xml", "application/vnd.openxmlformats-officedocument.theme+xml"));
    for (const n of notesSlides) overrides.push(override(`/ppt/notesSlides/notesSlide${n}.xml`, `${pml}.notesSlide+xml`));
  }
  return xmlDeclaration + el("Types", { xmlns: ns.ct }, defaults.join("") + overrides.join(""));
}

const pmlNamespaces = { "xmlns:a": ns.a, "xmlns:r": ns.r, "xmlns:p": ns.p };

/** The first master id; ids of masters and layouts share one range, from 2^31. */
const masterId = 2147483648;
const layoutId = 2147483649;
/** Slide ids start at 256. */
export const firstSlideId = 256;

export function presentationXml(slideRelIds: readonly string[], notesMasterRelId: string | undefined): string {
  const slides = slideRelIds.map((relId, i) => el("p:sldId", { id: firstSlideId + i, "r:id": relId })).join("");
  return (
    xmlDeclaration +
    el(
      "p:presentation",
      { ...pmlNamespaces, saveSubsetFonts: 1 },
      el("p:sldMasterIdLst", undefined, el("p:sldMasterId", { id: masterId, "r:id": "rId1" })) +
        (notesMasterRelId ? el("p:notesMasterIdLst", undefined, el("p:notesMasterId", { "r:id": notesMasterRelId })) : "") +
        el("p:sldIdLst", undefined, slides) +
        el("p:sldSz", { cx: slideWidth, cy: slideHeight }) +
        el("p:notesSz", { cx: notesWidth, cy: notesHeight }),
    )
  );
}

export function presPropsXml(): string {
  return xmlDeclaration + el("p:presentationPr", pmlNamespaces);
}

export function viewPropsXml(): string {
  return xmlDeclaration + el("p:viewPr", pmlNamespaces, el("p:normalViewPr") + el("p:gridSpacing", { cx: 76200, cy: 76200 }));
}

export function tableStylesXml(): string {
  return xmlDeclaration + el("a:tblStyleLst", { "xmlns:a": ns.a, def: "{5C22544A-7EE6-4342-B048-85BDC9FD1C3A}" });
}

/** The empty group every shape tree starts with. */
export function shapeTreeStart(): string {
  return (
    el("p:nvGrpSpPr", undefined, el("p:cNvPr", { id: 1, name: "" }) + el("p:cNvGrpSpPr") + el("p:nvPr")) +
    el(
      "p:grpSpPr",
      undefined,
      el("a:xfrm", undefined, el("a:off", { x: 0, y: 0 }) + el("a:ext", { cx: 0, cy: 0 }) + el("a:chOff", { x: 0, y: 0 }) + el("a:chExt", { cx: 0, cy: 0 })),
    )
  );
}

function transform(box: { x: number; y: number; cx: number; cy: number }): string {
  return el("a:xfrm", undefined, el("a:off", { x: box.x, y: box.y }) + el("a:ext", { cx: box.cx, cy: box.cy }));
}

/** A placeholder shape with no text of its own, for masters and layouts. */
function placeholder(id: number, name: string, ph: Record<string, string | number>, box: { x: number; y: number; cx: number; cy: number }): string {
  return el(
    "p:sp",
    undefined,
    el("p:nvSpPr", undefined, el("p:cNvPr", { id, name }) + el("p:cNvSpPr", undefined, el("a:spLocks", { noGrp: 1 })) + el("p:nvPr", undefined, el("p:ph", ph))) +
      el("p:spPr", undefined, transform(box)) +
      el("p:txBody", undefined, el("a:bodyPr") + el("a:lstStyle") + el("a:p", undefined, el("a:endParaRPr", { lang: "en-US" }))),
  );
}

const colorMap = {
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

function levelStyle(tag: string, size: number, extra: Record<string, string | number> = {}): string {
  return el(
    tag,
    { algn: "l", ...extra },
    el("a:defRPr", { sz: size, kern: 1200 }, el("a:solidFill", undefined, el("a:schemeClr", { val: "tx1" })) + el("a:latin", { typeface: "+mn-lt" })),
  );
}

export function slideMasterXml(): string {
  const titleStyle = el(
    "p:titleStyle",
    undefined,
    el(
      "a:lvl1pPr",
      { algn: "l" },
      el("a:defRPr", { sz: 4400, b: 1, kern: 1200 }, el("a:solidFill", undefined, el("a:schemeClr", { val: "tx1" })) + el("a:latin", { typeface: "+mj-lt" })),
    ),
  );
  const bodyStyle = el("p:bodyStyle", undefined, levelStyle("a:lvl1pPr", 2400, { marL: 0, indent: 0 }));
  const otherStyle = el("p:otherStyle", undefined, levelStyle("a:lvl1pPr", 1800));
  return (
    xmlDeclaration +
    el(
      "p:sldMaster",
      pmlNamespaces,
      el(
        "p:cSld",
        undefined,
        el("p:bg", undefined, el("p:bgRef", { idx: 1001 }, el("a:schemeClr", { val: "bg1" }))) +
          el(
            "p:spTree",
            undefined,
            shapeTreeStart() + placeholder(2, "Title Placeholder 1", { type: "title" }, titleBox) + placeholder(3, "Text Placeholder 2", { type: "body", idx: 1 }, bodyBox),
          ),
      ) +
        el("p:clrMap", colorMap) +
        el("p:sldLayoutIdLst", undefined, el("p:sldLayoutId", { id: layoutId, "r:id": "rId1" })) +
        el("p:txStyles", undefined, titleStyle + bodyStyle + otherStyle),
    )
  );
}

export function slideLayoutXml(): string {
  return (
    xmlDeclaration +
    el(
      "p:sldLayout",
      { ...pmlNamespaces, type: "titleOnly", preserve: 1 },
      el("p:cSld", { name: "Title Only" }, el("p:spTree", undefined, shapeTreeStart() + placeholder(2, "Title 1", { type: "title" }, titleBox))) +
        el("p:clrMapOvr", undefined, el("a:masterClrMapping")),
    )
  );
}

/** The notes page: a picture of the slide above the notes. */
export const notesSlideImageBox = { x: 685800, y: 1143000, cx: 5486400, cy: 3086100 } as const;
export const notesBodyBox = { x: 685800, y: 4400550, cx: 5486400, cy: 3600450 } as const;

export function notesMasterXml(): string {
  return (
    xmlDeclaration +
    el(
      "p:notesMaster",
      pmlNamespaces,
      el(
        "p:cSld",
        undefined,
        el("p:bg", undefined, el("p:bgRef", { idx: 1001 }, el("a:schemeClr", { val: "bg1" }))) +
          el(
            "p:spTree",
            undefined,
            shapeTreeStart() +
              placeholder(2, "Slide Image Placeholder 1", { type: "sldImg", idx: 2 }, notesSlideImageBox) +
              placeholder(3, "Notes Placeholder 2", { type: "body", idx: 3 }, notesBodyBox),
          ),
      ) +
        el("p:clrMap", colorMap) +
        el("p:notesStyle", undefined, levelStyle("a:lvl1pPr", 1200, { marL: 0 })),
    )
  );
}

const sysColor = (name: string, val: string, lastClr: string) => el(`a:${name}`, undefined, el("a:sysClr", { val, lastClr }));
const rgbColor = (name: string, val: string) => el(`a:${name}`, undefined, el("a:srgbClr", { val }));
const phColorFill = el("a:solidFill", undefined, el("a:schemeClr", { val: "phClr" }));

export function themeXml(name: string): string {
  const colors = el(
    "a:clrScheme",
    { name: "Molat" },
    sysColor("dk1", "windowText", "000000") +
      sysColor("lt1", "window", "FFFFFF") +
      rgbColor("dk2", "1C1C1E") +
      rgbColor("lt2", "F2F2F5") +
      rgbColor("accent1", "2F6FED") +
      rgbColor("accent2", "ED7D31") +
      rgbColor("accent3", "A5A5A5") +
      rgbColor("accent4", "FFC000") +
      rgbColor("accent5", "5B9BD5") +
      rgbColor("accent6", "70AD47") +
      rgbColor("hlink", "2F6FED") +
      rgbColor("folHlink", "954F72"),
  );
  const font = (tag: string, typeface: string) => el(tag, undefined, el("a:latin", { typeface }) + el("a:ea", { typeface: "" }) + el("a:cs", { typeface: "" }));
  const fonts = el("a:fontScheme", { name: "Molat" }, font("a:majorFont", "Calibri") + font("a:minorFont", "Calibri"));
  const line = (w: number) => el("a:ln", { w }, phColorFill);
  const format = el(
    "a:fmtScheme",
    { name: "Molat" },
    el("a:fillStyleLst", undefined, phColorFill + phColorFill + phColorFill) +
      el("a:lnStyleLst", undefined, line(6350) + line(12700) + line(19050)) +
      el("a:effectStyleLst", undefined, el("a:effectStyle", undefined, el("a:effectLst")).repeat(3)) +
      el("a:bgFillStyleLst", undefined, phColorFill + phColorFill + phColorFill),
  );
  return xmlDeclaration + el("a:theme", { "xmlns:a": ns.a, name }, el("a:themeElements", undefined, colors + fonts + format));
}
