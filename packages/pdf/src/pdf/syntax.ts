// PDF file syntax: numbers, names, strings, and a file of numbered objects with its cross-reference table.

/** A number as PDF writes it: at most three decimals, no exponent. */
export function num(value: number): string {
  if (!Number.isFinite(value)) return "0";
  const rounded = Math.round(value * 1000) / 1000;
  return Object.is(rounded, -0) ? "0" : String(rounded);
}

/** A PDF name, e.g. `/Helvetica`. Characters outside printable ASCII and delimiters are written as #xx. */
export function name(value: string): string {
  let out = "/";
  for (const byte of new TextEncoder().encode(value)) {
    const char = String.fromCharCode(byte);
    out += byte < 0x21 || byte > 0x7e || "#()<>[]{}/%".includes(char) ? `#${byte.toString(16).padStart(2, "0")}` : char;
  }
  return out;
}

/**
 * A text string: PDFDocEncoding-safe ASCII as a literal `(…)`, anything else as UTF-16BE hex with a byte-order mark.
 */
export function textString(value: string): string {
  if (/^[\x20-\x7e]*$/.test(value)) return `(${value.replace(/[\\()]/g, (c) => `\\${c}`)})`;
  let hex = "<FEFF";
  for (let i = 0; i < value.length; i++) hex += value.charCodeAt(i).toString(16).padStart(4, "0").toUpperCase();
  return `${hex}>`;
}

/** An ASCII string as a literal `(…)`, e.g. a URI. Other bytes are escaped as octal. */
export function byteString(value: string): string {
  let out = "(";
  for (const byte of new TextEncoder().encode(value)) {
    const char = String.fromCharCode(byte);
    if (char === "\\" || char === "(" || char === ")") out += `\\${char}`;
    else if (byte < 0x20 || byte > 0x7e) out += `\\${byte.toString(8).padStart(3, "0")}`;
    else out += char;
  }
  return `${out})`;
}

export const ref = (id: number) => `${id} 0 R`;

/** The numbered objects of a PDF file. Object ids are handed out first and filled in later, so objects can refer to each other. */
export class PdfFile {
  private readonly bodies: (Uint8Array | undefined)[] = [];

  allocate(): number {
    this.bodies.push(undefined);
    return this.bodies.length;
  }

  /** Sets an object to a dictionary, array or other value, written as PDF source text. */
  set(id: number, value: string): void {
    this.bodies[id - 1] = latin1(value);
  }

  /** Sets an object to a stream. `dictionary` is the inner part of `<< … >>` without /Length. */
  setStream(id: number, dictionary: string, data: Uint8Array): void {
    const head = latin1(`<<${dictionary} /Length ${data.length}>>\nstream\n`);
    const tail = latin1("\nendstream");
    const body = new Uint8Array(head.length + data.length + tail.length);
    body.set(head);
    body.set(data, head.length);
    body.set(tail, head.length + data.length);
    this.bodies[id - 1] = body;
  }

  add(value: string): number {
    const id = this.allocate();
    this.set(id, value);
    return id;
  }

  /** The whole file: header, objects, cross-reference table and trailer. */
  toBytes(trailer: string): Uint8Array {
    const chunks: Uint8Array[] = [latin1("%PDF-1.7\n%\xe2\xe3\xcf\xd3\n")];
    let length = chunks[0]!.length;
    const offsets: number[] = [];
    this.bodies.forEach((body, index) => {
      if (!body) throw new Error(`PDF object ${index + 1} was never written`);
      offsets.push(length);
      const head = latin1(`${index + 1} 0 obj\n`);
      const tail = latin1("\nendobj\n");
      chunks.push(head, body, tail);
      length += head.length + body.length + tail.length;
    });
    let xref = `xref\n0 ${this.bodies.length + 1}\n0000000000 65535 f \n`;
    for (const offset of offsets) xref += `${String(offset).padStart(10, "0")} 00000 n \n`;
    xref += `trailer\n<</Size ${this.bodies.length + 1} ${trailer}>>\nstartxref\n${length}\n%%EOF\n`;
    chunks.push(latin1(xref));
    const out = new Uint8Array(length + chunks[chunks.length - 1]!.length);
    let at = 0;
    for (const chunk of chunks) {
      out.set(chunk, at);
      at += chunk.length;
    }
    return out;
  }
}

/** Bytes of a string whose characters are all below U+0100. */
export function latin1(value: string): Uint8Array {
  const bytes = new Uint8Array(value.length);
  for (let i = 0; i < value.length; i++) bytes[i] = value.charCodeAt(i) & 0xff;
  return bytes;
}
