import { own } from "../own.ts";
import { tagMarks } from "../tags.ts";

/** An open element, with the marks its children are sure to have around them. */
interface Open {
  readonly name: string;
  /** Whether the reader is sure to read its children. */
  readonly isRead: boolean;
  /** Marks nothing inside takes off. */
  readonly lasting: number;
  /** Marks a style inside can take off. */
  readonly removable: number;
}

/**
 * Counts, while HTML is parsed, what the marks around its elements are sure to cost the reader (`marksOf` in read.ts), so a
 * read that will be refused stops there instead of after the whole tree. Never more than the reader counts: elements it may
 * not read, and marks it may drop, count as nothing.
 */
export class MarksAhead {
  private readonly open: Open[] = [{ name: "", isRead: true, lasting: 0, removable: 0 }];
  /** Elements the reader leaves out, with all they hold. */
  private readonly ignored: ReadonlySet<string>;
  /** Set by the comment that starts Word's list marker, inside which the reader takes text without marks. */
  private isUnsure = false;

  constructor(ignored: ReadonlySet<string>) {
    this.ignored = ignored;
  }

  /** What the marks around an element cost at least. */
  openElement(name: string, attribs: Readonly<Record<string, string>>): number {
    const parent = this.open[this.open.length - 1]!;
    const isRead = parent.isRead && !this.isUnsure && !this.ignored.has(name) && isSurelyRead(name, attribs, parent.name);
    if (!isRead) {
      this.open.push({ name, isRead, lasting: 0, removable: 0 });
      return 0;
    }
    let { lasting, removable } = parent;
    const isMarked = !readWithoutMarks.has(name);
    const type = isMarked ? attribs["data-mark"] ?? own(tagMarks, name) : undefined;
    if (type !== undefined && removedByStyle.has(type)) removable++;
    // A link takes the place of the one around it, so it may add none.
    else if (type !== undefined && type !== "link") lasting++;
    if (attribs.style !== undefined) removable = 0;
    this.open.push({ name, isRead, lasting, removable });
    return isMarked ? parent.lasting + parent.removable : 0;
  }

  closeElement(): void {
    this.open.pop();
  }

  comment(text: string): void {
    if (/supportLists/i.test(text)) this.isUnsure = true;
  }
}

const removedByStyle: ReadonlySet<string> = new Set(["bold", "italic", "underline", "strike", "superscript", "subscript", "highlight"]);

/** Elements the reader takes whole, or whose children it doesn't read as it reads others. */
const readAnotherWay: ReadonlySet<string> = new Set(["br", "img", "video", "audio", "hr", "pre", "caption", "colgroup", "col", "math"]);

/** Table parts, each with the elements it has to be in to be read. */
const partOf: Readonly<Record<string, readonly string[]>> = { thead: ["table"], tbody: ["table"], tfoot: ["table"], tr: ["table", "thead", "tbody", "tfoot"], td: ["tr"], th: ["tr"] };

/** Elements that hold only table parts. */
const tableParents: ReadonlySet<string> = new Set(["table", "thead", "tbody", "tfoot", "tr"]);

/** Elements the reader can go through without copying the marks around them or adding their own. */
const readWithoutMarks: ReadonlySet<string> = new Set(["li", "figcaption", ...Object.keys(partOf)]);

function isSurelyRead(name: string, attribs: Readonly<Record<string, string>>, parent: string): boolean {
  if (attribs["data-type"] !== undefined || attribs["data-atom"] !== undefined) return false;
  // KaTeX draws a formula a second time in this one, which the reader leaves out.
  if (attribs.class?.includes("katex-html")) return false;
  const parents = own(partOf, name);
  if (parents) return parents.includes(parent);
  return !tableParents.has(parent) && !readAnotherWay.has(name);
}
