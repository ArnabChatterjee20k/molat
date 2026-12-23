// Where the parts of a slide go. PowerPoint sets the text itself, so heights here are estimates that leave room.

/** A place on the slide, in EMU. */
export interface Box {
  readonly x: number;
  readonly y: number;
  readonly cx: number;
  readonly cy: number;
}

/** Something on a slide besides its running text: a table says how high it is at a font size; a picture or a chart takes the height it is given. */
export interface Figure {
  readonly tableHeight: ((width: number, size: number) => number) | null;
}

/** A figure's place, and for a table the font size it is set in, in hundredths of a point. */
export interface PlacedFigure<T extends Figure> {
  readonly figure: T;
  readonly box: Box;
  readonly size: number;
}

export const gap = 228600;
/** Font sizes a table is tried in, largest first. */
const tableSizes = [1800, 1600, 1400, 1200, 1000, 800] as const;
/** A table this small only makes sense when nothing larger fits. */
const comfortableSize = 1200;
/** A picture or chart is given at least this height before tables and figures go side by side. */
const smallestFigure = 1600000;
/** The most of the area running text may take and still go above the figures; longer text goes beside them. */
const textAbove = 0.4;

/** The places of a slide's text (`textHeight` high at the area's full width, 0 for none) and its figures, from top to bottom in document order. */
export function placeFigures<T extends Figure>(area: Box, textHeight: number, figures: readonly T[]): { text: Box; figures: PlacedFigure<T>[] } {
  if (figures.length === 0) return { text: area, figures: [] };
  if (textHeight === 0) return { text: area, figures: placeWithoutText(area, figures) };
  if (textHeight <= area.cy * textAbove) {
    const below = area.y + textHeight + gap / 2;
    return { text: { ...area, cy: textHeight }, figures: placeWithoutText({ ...area, y: below, cy: area.y + area.cy - below }, figures) };
  }
  const [left, right] = halves(area);
  return { text: left, figures: placeWithoutText(right, figures) };
}

function placeWithoutText<T extends Figure>(area: Box, figures: readonly T[]): PlacedFigure<T>[] {
  const tables = figures.filter((figure) => figure.tableHeight);
  const others = figures.filter((figure) => !figure.tableHeight);
  const isTight = sizeFor(area, figures) < comfortableSize;
  if (!isTight || tables.length === 0 || others.length === 0) return stack(area, figures);
  const [left, right] = halves(area);
  return [...stack(left, tables), ...stack(right, others)];
}

export function halves(area: Box): [Box, Box] {
  const half = Math.floor((area.cx - gap) / 2);
  return [{ ...area, cx: half }, { ...area, x: area.x + half + gap, cx: half }];
}

const tablesHeight = (area: Box, figures: readonly Figure[], size: number): number => figures.reduce((sum, figure) => sum + (figure.tableHeight?.(area.cx, size) ?? 0), 0);

/** The largest font size at which the tables leave the other figures room, or 0 when none does. */
function sizeFor(area: Box, figures: readonly Figure[]): number {
  const others = figures.filter((figure) => !figure.tableHeight).length;
  const room = area.cy - gap * (figures.length - 1) - others * smallestFigure;
  return tableSizes.find((size) => tablesHeight(area, figures, size) <= room) ?? 0;
}

function stack<T extends Figure>(area: Box, figures: readonly T[]): PlacedFigure<T>[] {
  const size = sizeFor(area, figures) || tableSizes[tableSizes.length - 1]!;
  const others = figures.filter((figure) => !figure.tableHeight).length;
  const left = area.cy - gap * (figures.length - 1) - tablesHeight(area, figures, size);
  const each = Math.max(Math.floor(left / Math.max(1, others)), Math.floor(area.cy / (figures.length * 4)), 1);
  let y = area.y;
  return figures.map((figure) => {
    const box: Box = { x: area.x, y: Math.round(y), cx: area.cx, cy: Math.round(figure.tableHeight?.(area.cx, size) ?? each) };
    y += box.cy + gap;
    return { figure, box, size };
  });
}
