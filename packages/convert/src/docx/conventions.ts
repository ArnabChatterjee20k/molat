// How Molat structure is spelled in WordprocessingML, shared by export and import.

/** Tag of the content control that wraps a blockquote's blocks. In a list item the item's level follows after a colon. */
export const blockquoteTag = "molat:blockquote";
/** Tag of the content control around a mention; the id follows after a colon. */
export const mentionTag = "molat:mention";
/** Word's limit on the length of a tag. */
export const maxTagLength = 64;
/** Tag of the content control around a code block; the language follows after a colon. */
export const codeBlockTag = "molat:code_block";

/** Word's named highlight colors (ST_HighlightColor), as written in `w:highlight`. */
export const highlightNames = [
  "yellow",
  "green",
  "cyan",
  "magenta",
  "blue",
  "red",
  "darkBlue",
  "darkCyan",
  "darkGreen",
  "darkMagenta",
  "darkRed",
  "darkYellow",
  "darkGray",
  "lightGray",
  "black",
  "white",
] as const;
/** A highlight mark with no color is written as Word's yellow, and Word's yellow reads back as no color. */
export const defaultHighlight = "yellow";

/** English Metric Units per CSS pixel (914400 per inch, 96 pixels per inch). */
export const emuPerPixel = 9525;
/** Text width of a Letter page with 1-inch margins, in CSS pixels. Wider images are scaled down to fit. */
export const maxImageWidth = 624;
/** Text height of a Letter page with 1-inch margins, in CSS pixels. Taller images are scaled down to fit. */
export const maxImageHeight = 864;

/** Name (`wp:docPr`) of the picture of a chart: the importer leaves it out, since the data table after it holds the chart's data. */
export const chartPictureName = "Molat chart";

/** Whether a picture's name is one export gives a chart's picture: the name, a space and the drawing's number. */
export const isChartPictureName = (name: string | undefined): boolean => new RegExp(`^${chartPictureName} \\d+$`).test(name ?? "");

/** The hidden bookmark around one stretch of a comment's text, when the comment is on more than one. `group` counts the comments, `index` their stretches. */
export const commentStretchName = (group: number, index: number): string => `_MolatComment_${group}_${index}`;

/** Which comment a bookmark of ours belongs to, or undefined for any other bookmark. */
export const commentStretchGroup = (name: string | undefined): string | undefined => /^_MolatComment_(\d{1,9})_\d{1,9}$/.exec(name ?? "")?.[1];
