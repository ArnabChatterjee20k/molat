/** Thrown for a document the export won't take on: nested too deep, or too much text. */
export class PdfExportError extends Error {
  override readonly name = "PdfExportError";
  readonly code: "too_deep" | "too_large";
  /** What the caller can do about it. */
  readonly fix: string;

  constructor(code: PdfExportError["code"], message: string, fix: string) {
    super(message);
    this.code = code;
    this.fix = fix;
  }
}
