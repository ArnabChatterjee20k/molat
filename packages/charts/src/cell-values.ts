// Reading one CSV cell as a number, percent, currency amount or date. Every reader here works on
// short strings only (MAX_VALUE_LENGTH), so its patterns stay cheap whatever the cell holds.

/** Which character separates the integer part from the fraction: "1,234.5" or "1.234,5". */
export type DecimalSeparator = "." | ",";

/** Whether a slash or dot date puts the month or the day first: 03/04/2024. */
export type DayOrder = "mdy" | "dmy";

/** A cell read as a number, with what it measured. */
export interface NumberCell {
  value: number;
  kind: "number" | "percent" | "currency";
  /** The currency symbol, for currency cells. */
  unit?: string;
}

const MAX_VALUE_LENGTH = 64;
const MISSING = new Set(["", "na", "n/a", "nan", "null", "none", "-", "–", "—", "#n/a", "?", "#div/0!", "#value!", "#ref!", "#num!", "#name?", "#null!"]);
const CURRENCY_SYMBOLS = "$€£¥₹₩₽₺₪฿₣";
const LEADING_CURRENCY = new RegExp(`^[${CURRENCY_SYMBOLS}]`);
const TRAILING_CURRENCY = new RegExp(`[${CURRENCY_SYMBOLS}]$`);

// Integer part with group separators (all the same one) or plain digits, then an optional fraction.
const DIGITS_WITH_DOT = /^(?:\d{1,3}([,   '])\d{3}(?:\1\d{3})*|\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
const DIGITS_WITH_COMMA = /^(?:\d{1,3}([.   '])\d{3}(?:\1\d{3})*|\d*)(?:,\d+)?$/;

/** Whether a cell stands for "no value": empty, NA, null, a dash and the like. */
export function isMissingCell(cell: string): boolean {
  if (cell.length > 8) return false;
  const code = cell.charCodeAt(0);
  if (code >= 48 && code <= 57) return false;
  return MISSING.has(cell.trim().toLowerCase());
}

/** The cell as a number, percent or currency amount, or undefined when it is not one. */
const PLAIN_DECIMAL = /^-?\d{1,15}(?:\.\d{1,15})?$/;

export function parseNumberCell(cell: string, decimal: DecimalSeparator): NumberCell | undefined {
  // Most cells are plain numbers: read those without the general path.
  if (decimal === "." ? PLAIN_DECIMAL.test(cell) : /^-?\d{1,15}$/.test(cell)) {
    const value = Number(cell);
    return { value: value === 0 ? 0 : value, kind: "number" };
  }
  let text = cell.trim();
  if (text.length === 0 || text.length > MAX_VALUE_LENGTH) return undefined;
  let negative = false;
  if (text.startsWith("(") && text.endsWith(")")) {
    negative = true;
    text = text.slice(1, -1).trim();
  }
  const sign = /^[-+−]/.exec(text)?.[0];
  if (sign) text = text.slice(1).trimStart();
  let unit: string | undefined;
  const leading = LEADING_CURRENCY.exec(text)?.[0];
  if (leading) {
    unit = leading;
    text = text.slice(1).trimStart();
  }
  if (!sign && unit && /^[-−]/.test(text)) {
    negative = !negative;
    text = text.slice(1);
  }
  let percent = false;
  if (text.endsWith("%")) {
    percent = true;
    text = text.slice(0, -1).trimEnd();
  }
  const trailing = unit ? undefined : TRAILING_CURRENCY.exec(text)?.[0];
  if (trailing) {
    unit = trailing;
    text = text.slice(0, -1).trimEnd();
  }
  if (percent && unit) return undefined;
  if (!/\d/.test(text)) return undefined;
  const match = (decimal === "." ? DIGITS_WITH_DOT : DIGITS_WITH_COMMA).exec(text);
  if (!match) return undefined;
  const group = match[1];
  let plain = group ? text.split(group).join("") : text;
  if (decimal === ",") plain = plain.replace(",", ".");
  let value = Number(plain);
  if (!Number.isFinite(value)) return undefined;
  if (negative !== (sign === "-" || sign === "−")) value = -value;
  if (value === 0) value = 0;
  if (percent) return { value, kind: "percent" };
  if (unit) return { value, kind: "currency", unit };
  return { value, kind: "number" };
}

const ISO_DATE = /^(\d{4})-(\d{2})(?:-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}:?\d{2})?)?)?$/;
const YEAR_FIRST = /^(\d{4})[/.](\d{1,2})[/.](\d{1,2})$/;
const YEAR_LAST = /^(\d{1,2})([/.-])(\d{1,2})\2(\d{4})$/;
const NAMED_MONTH = /^(?:(\d{1,2})\s+)?([a-z]{3,9})\.?\s+(?:(\d{1,2}),?\s+)?(\d{4})$/i;
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const FULL_MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

/** The two leading numbers of a slash or dot date (03/04/2024 gives [3, 4]), to pick its day order. */
export function slashDateParts(cell: string): [number, number] | undefined {
  const text = cell.trim();
  if (text.length > MAX_VALUE_LENGTH) return undefined;
  const match = YEAR_LAST.exec(text);
  return match ? [Number(match[1]), Number(match[3])] : undefined;
}

/** The cell as a UTC timestamp in milliseconds, or undefined when it is not a date. */
export function parseDateCell(cell: string, order: DayOrder): number | undefined {
  const text = cell.trim();
  if (text.length < 6 || text.length > MAX_VALUE_LENGTH) return undefined;
  let match = ISO_DATE.exec(text);
  if (match) {
    const [, y, mo, d, h, mi, s, frac, zone] = match;
    const ms = frac ? Math.floor(Number(`0.${frac}`) * 1000) : 0;
    const local = utc(Number(y), Number(mo), d ? Number(d) : 1, h ? Number(h) : 0, mi ? Number(mi) : 0, s ? Number(s) : 0, ms);
    if (local === undefined) return undefined;
    return zone && zone !== "Z" ? withZone(local, zone) : local;
  }
  match = YEAR_FIRST.exec(text);
  if (match) return utc(Number(match[1]), Number(match[2]), Number(match[3]));
  match = YEAR_LAST.exec(text);
  if (match) {
    const first = Number(match[1]);
    const second = Number(match[3]);
    return order === "mdy" ? utc(Number(match[4]), first, second) : utc(Number(match[4]), second, first);
  }
  match = NAMED_MONTH.exec(text);
  if (match) {
    const name = match[2]!.toLowerCase();
    let month = MONTHS.indexOf(name) + 1;
    if (month === 0) month = FULL_MONTHS.indexOf(name) + 1;
    if (month === 0 || (match[1] && match[3])) return undefined;
    const day = Number(match[1] ?? match[3] ?? 1);
    return utc(Number(match[4]), month, day);
  }
  return undefined;
}

function utc(year: number, month: number, day: number, hour = 0, minute = 0, second = 0, ms = 0): number | undefined {
  if (year < 1000 || month < 1 || month > 12 || day < 1 || hour > 23 || minute > 59 || second > 59) return undefined;
  if (day > 28 && day > daysInMonth(year, month)) return undefined;
  return Date.UTC(year, month - 1, day, hour, minute, second, ms);
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 29 : 28;
  return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31;
}

function withZone(local: number, zone: string): number | undefined {
  const digits = zone.replace(":", "");
  const hours = Number(digits.slice(1, 3));
  const minutes = Number(digits.slice(3, 5));
  if (hours > 23 || minutes > 59) return undefined;
  const offset = (hours * 60 + minutes) * 60_000;
  return zone.startsWith("-") ? local + offset : local - offset;
}
