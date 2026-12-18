/** Why the charts package refused an input. Stable strings, safe to show and to match on. */
export type ChartErrorCode =
  | "input_too_large"
  | "too_many_rows"
  | "too_many_columns"
  | "too_many_cells"
  | "cell_too_large"
  | "unclosed_quote"
  | "empty_table"
  | "invalid_spec"
  | "unsupported_version"
  | "unknown_column"
  | "wrong_column_type"
  | "value_out_of_range"
  | "data_unavailable";

/** The only error the charts package throws for bad input. */
export class ChartError extends Error {
  override readonly name = "ChartError";
  readonly code: ChartErrorCode;
  constructor(code: ChartErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}
