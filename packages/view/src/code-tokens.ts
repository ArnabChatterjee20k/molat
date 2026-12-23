// Splits code into colored parts. Every scanner here moves forward only, or remembers that a search found nothing,
// so its time and memory grow in line with the code, whatever is in it. Nesting is kept on a list, never the call stack.
import type { CodeLanguageId } from "./code-language.ts";

export const codeTokenKinds = ["comment", "keyword", "string", "constant", "function", "type", "property"] as const;
export type CodeTokenKind = (typeof codeTokenKinds)[number];

/** A colored part of some code. What lies between two of them has the text's own color. */
export interface CodeToken {
  readonly kind: CodeTokenKind;
  readonly from: number;
  readonly to: number;
}

type Add = (kind: CodeTokenKind, from: number, to: number) => void;

/** The colored parts of `code`, in order and without overlap. */
export function codeTokens(code: string, language: CodeLanguageId): CodeToken[] {
  const tokens: CodeToken[] = [];
  scan(language, code, (kind, from, to) => {
    if (to > from) tokens.push({ kind, from, to });
  });
  return tokens;
}

function scan(language: CodeLanguageId, code: string, add: Add): void {
  if (language === "text") return;
  if (language === "json") return scanJson(code, add);
  if (language === "css" || language === "scss") return scanCss(code, add, language === "scss");
  if (language === "html" || language === "xml") return scanMarkup(code, add, language === "html");
  if (language === "php") return scanPhp(code, add);
  if (language === "bash") return scanShell(code, add);
  if (language === "yaml" || language === "toml") return scanSettings(code, add, language);
  if (language === "markdown") return scanMarkdown(code, add);
  if (language === "diff") return scanDiff(code, add);
  if (language === "dockerfile") return scanDockerfile(code, add);
  scanCode(code, add, syntaxes[language]);
}

// ---- Shared pieces ------------------------------------------------------------------------

const SPACE = /\s+/y;
const NUMBER = /(?:0[xX][\da-fA-F_]+|0[bBoO][\d_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?)[\p{L}\d_]*/uy;
const WORD = /[\p{L}_$][\p{L}\p{N}_$]*/uy;

/** Where `pattern` (sticky) matches from `at` to, or `at` when it doesn't. */
function endOf(pattern: RegExp, code: string, at: number): number {
  pattern.lastIndex = at;
  return pattern.test(code) ? pattern.lastIndex : at;
}

/** Where the line holding `at` ends. */
function lineEnd(code: string, at: number): number {
  const end = code.indexOf("\n", at);
  return end < 0 ? code.length : end;
}

/** The end of the first `text` at or after `at`, or of the code when there is none. */
function endPast(code: string, text: string, at: number): number {
  const found = code.indexOf(text, at);
  return found < 0 ? code.length : found + text.length;
}

const isDigit = (char: string | undefined): boolean => char !== undefined && char >= "0" && char <= "9";

/** Calls `visit` with the start and end of each line. */
function forEachLine(code: string, visit: (from: number, to: number) => void): void {
  for (let from = 0; from <= code.length; ) {
    const to = lineEnd(code, from);
    visit(from, to);
    from = to + 1;
  }
}

interface Quote {
  readonly open: string;
  readonly close: string;
  readonly spansLines?: boolean;
  /** How its closing mark is written inside it. Default: after a backslash. */
  readonly escape?: "backslash" | "doubled" | "none";
  /** Holds code between `${` and `}`. */
  readonly holdsCode?: boolean;
}

const single: Quote = { open: "'", close: "'" };
const double: Quote = { open: '"', close: '"' };
const tripleDouble: Quote = { open: '"""', close: '"""', spansLines: true };

/** Where a quoted text whose content starts at `at` stops: after its closing mark, before code it holds, or at the end of its last line. */
function quotedEnd(code: string, at: number, quote: Quote): { readonly end: number; readonly reason: "closed" | "code" | "cut" } {
  const { close, spansLines, escape = "backslash", holdsCode } = quote;
  for (let i = at; i < code.length; i++) {
    const char = code[i];
    if (char === "\\" && escape === "backslash") i++;
    else if (char === "\n" && !spansLines) return { end: i, reason: "cut" };
    else if (holdsCode && char === "$" && code[i + 1] === "{") return { end: i, reason: "code" };
    else if (char === close[0] && code.startsWith(close, i)) {
      if (escape === "doubled" && code[i + close.length] === close) i++;
      else return { end: i + close.length, reason: "closed" };
    }
  }
  return { end: code.length, reason: "cut" };
}

// ---- Languages of words, quotes and braces ------------------------------------------------

interface Syntax {
  readonly keywords: ReadonlySet<string>;
  readonly types: ReadonlySet<string>;
  readonly constants: ReadonlySet<string>;
  readonly ignoresCase?: boolean;
  readonly lineComments: readonly string[];
  readonly blockComments: readonly (readonly [open: string, close: string])[];
  /** Longer opening marks first. */
  readonly quotes: readonly Quote[];
  /** `/…/` where a value can start is a regular expression. */
  readonly hasRegex?: boolean;
  /** `<Tag>` where a value can start is an element. */
  readonly hasElements?: boolean;
  /** `name:` is an object's key. */
  readonly hasKeys?: boolean;
  /** `'a` with no closing mark is a lifetime, and `name!` a macro. */
  readonly isRust?: boolean;
  /** `#word` starting a line is a directive. */
  readonly hasDirectives?: boolean;
  /** What `@word` is. */
  readonly at?: CodeTokenKind;
  /** `<T extends …>` where a value can start lists types, also when `<Tag>` is an element. */
  readonly hasTypeLists?: boolean;
  /** What opens a text of several lines and names the word that ends it, as its second group. */
  readonly heredoc?: RegExp;
  /** `$word` is a variable. */
  readonly hasDollarVariables?: boolean;
}

const words = (text: string): ReadonlySet<string> => new Set(text.split(" "));
const slashComments = { lineComments: ["//"], blockComments: [["/*", "*/"]] as const };
const commonConstants = words("true false null");

const jsKeywords =
  "as async await break case catch class const continue debugger default delete do else export extends finally for from function get if import in instanceof let new of return set static super switch this throw try typeof var void while with yield";
const javascript: Syntax = {
  ...slashComments,
  keywords: words(jsKeywords),
  types: words(""),
  constants: words("true false null undefined NaN Infinity"),
  quotes: [single, double, { open: "`", close: "`", spansLines: true, holdsCode: true }],
  hasRegex: true,
  hasElements: true,
  hasKeys: true,
  at: "function",
};
const typescript: Syntax = {
  ...javascript,
  keywords: words(`${jsKeywords} abstract declare enum implements infer interface is keyof namespace override private protected public readonly satisfies type`),
  types: words("any bigint boolean never number object string symbol unknown"),
  hasElements: false,
};

const c: Syntax = {
  ...slashComments,
  keywords: words("auto break case const continue default do else enum extern for goto if inline register restrict return sizeof static struct switch typedef union volatile while"),
  types: words("bool char double float int long short signed size_t ssize_t unsigned void int8_t int16_t int32_t int64_t uint8_t uint16_t uint32_t uint64_t"),
  constants: words("true false NULL"),
  quotes: [single, double],
  hasDirectives: true,
};

const php: Syntax = {
  ...slashComments,
  lineComments: ["//", "#"],
  keywords: words(
    "abstract and as break callable case catch class clone const continue declare default do echo else elseif enum extends final finally fn for foreach function global goto if implements include include_once instanceof insteadof interface match namespace new or print private protected public readonly require require_once return static switch throw trait try use while xor yield",
  ),
  types: words("array bool float int iterable mixed never object string void self parent"),
  constants: words("true false null TRUE FALSE NULL"),
  quotes: [{ ...single, spansLines: true }, { ...double, spansLines: true }],
  hasDollarVariables: true,
  heredoc: /<<<[ \t]*(["']?)([\p{L}_][\p{L}\p{N}_]{0,63})\1/uy,
};

type WordLanguage = Exclude<CodeLanguageId, "text" | "json" | "css" | "scss" | "html" | "xml" | "php" | "bash" | "yaml" | "toml" | "markdown" | "diff" | "dockerfile">;

const syntaxes: Readonly<Record<WordLanguage, Syntax>> = {
  javascript,
  jsx: javascript,
  typescript,
  tsx: { ...typescript, hasElements: true, hasTypeLists: true },
  c,
  cpp: {
    ...c,
    keywords: words(
      `${[...c.keywords].join(" ")} alignas alignof catch class co_await co_return co_yield concept consteval constexpr constinit const_cast decltype delete dynamic_cast explicit export final friend mutable namespace new noexcept operator override private protected public reinterpret_cast requires static_assert static_cast template this throw try typeid typename using virtual`,
    ),
    types: words(`${[...c.types].join(" ")} string string_view vector map set wchar_t`),
    constants: words("true false NULL nullptr"),
    quotes: [{ open: 'R"(', close: ')"', spansLines: true, escape: "none" }, single, double],
  },
  csharp: {
    ...slashComments,
    keywords: words(
      "abstract as async await base break case catch checked class const continue default delegate do else enum event explicit extern finally fixed for foreach get goto if implicit in init interface internal is lock namespace new operator out override params partial private protected public readonly record ref return sealed set sizeof stackalloc static struct switch this throw try typeof unchecked unsafe using virtual volatile when where while with yield",
    ),
    types: words("bool byte char decimal double dynamic float int long nint object sbyte short string uint ulong ushort var void"),
    constants: commonConstants,
    quotes: [tripleDouble, { open: '@"', close: '"', spansLines: true, escape: "doubled" }, single, double],
    hasDirectives: true,
  },
  go: {
    ...slashComments,
    keywords: words("break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var"),
    types: words("any bool byte comparable complex64 complex128 error float32 float64 int int8 int16 int32 int64 rune string uint uint8 uint16 uint32 uint64 uintptr"),
    constants: words("true false nil iota"),
    quotes: [single, double, { open: "`", close: "`", spansLines: true, escape: "none" }],
  },
  java: {
    ...slashComments,
    keywords: words(
      "abstract assert break case catch class const continue default do else enum extends final finally for goto if implements import instanceof interface native new package permits private protected public record return sealed static strictfp super switch synchronized this throw throws transient try var volatile while yield",
    ),
    types: words("boolean byte char double float int long short void"),
    constants: commonConstants,
    quotes: [tripleDouble, single, double],
    at: "function",
  },
  kotlin: {
    ...slashComments,
    keywords: words(
      "abstract actual as break by catch class companion const constructor continue crossinline data do else enum expect external final finally for fun get if import in infix init inline inner interface internal is lateinit noinline object open operator out override package private protected public reified return sealed set super suspend tailrec this throw try typealias val var vararg when where while",
    ),
    types: words("Any Boolean Byte Char Double Float Int Long Nothing Short String Unit"),
    constants: commonConstants,
    quotes: [tripleDouble, single, double],
    at: "function",
  },
  swift: {
    ...slashComments,
    keywords: words(
      "actor as associatedtype async await break case catch class continue convenience default defer deinit do dynamic else enum extension fallthrough fileprivate final for func get guard if import in indirect init inout internal is lazy let mutating nonmutating open operator override private protocol public repeat required rethrows return self set some static struct subscript super switch throw throws try typealias unowned var weak where while",
    ),
    types: words("Any Bool Character Double Float Int Self String Void"),
    constants: words("true false nil"),
    quotes: [tripleDouble, double],
    at: "function",
  },
  rust: {
    ...slashComments,
    keywords: words("as async await break const continue crate dyn else enum extern fn for if impl in let loop match mod move mut pub ref return self static struct super trait type union unsafe use where while"),
    types: words("bool char f32 f64 i8 i16 i32 i64 i128 isize str u8 u16 u32 u64 u128 usize Self"),
    constants: words("true false None"),
    quotes: [...["##", "#", ""].map((marks): Quote => ({ open: `r${marks}"`, close: `"${marks}`, spansLines: true, escape: "none" })), { ...double, spansLines: true }],
    isRust: true,
  },
  python: {
    lineComments: ["#"],
    blockComments: [],
    keywords: words("and as assert async await break case class continue def del elif else except finally for from global if import in is lambda match nonlocal not or pass raise return self try while with yield"),
    types: words("bool bytes dict float frozenset int list object set str tuple"),
    constants: words("True False None"),
    quotes: [tripleDouble, { open: "'''", close: "'''", spansLines: true }, single, double],
    at: "function",
  },
  ruby: {
    lineComments: ["#"],
    blockComments: [["=begin", "=end"]],
    keywords: words(
      "alias and begin break case class def defined? do else elsif end ensure extend for if in include module next not or private protected public raise redo require require_relative rescue retry return self super then undef unless until when while yield attr_accessor attr_reader attr_writer",
    ),
    types: words(""),
    constants: words("true false nil"),
    quotes: [{ ...single, spansLines: true }, { ...double, spansLines: true }, { open: "`", close: "`" }],
    hasRegex: true,
    // In capitals, as is usual: `list <<name` adds to a list.
    heredoc: /<<[~-]?(["'`]?)([A-Z_][A-Z\d_]{0,63})\1/y,
    at: "property",
  },
  sql: {
    lineComments: ["--"],
    blockComments: [["/*", "*/"]],
    keywords: words(
      "add after all alter analyze and any as asc before begin between by cascade case check column commit constraint create cross database declare default delete desc distinct drop else end except exists explain fetch first following for foreign from full function grant group having if ilike in index inner insert intersect into is join key language last lateral left like limit materialized natural not nulls of offset on or order outer over partition preceding primary procedure range recursive references replace returning returns revoke right rollback row rows schema select set some table temporary then to transaction trigger truncate unbounded union unique update using values view when where window with",
    ),
    types: words(
      "bigint bigserial binary bit blob boolean bool bytea char character date datetime decimal double enum float int integer interval json jsonb numeric precision real serial smallint text time timestamp timestamptz tinyint uuid varchar varying",
    ),
    constants: commonConstants,
    ignoresCase: true,
    quotes: [
      { ...single, spansLines: true, escape: "doubled" },
      { ...double, escape: "doubled" },
      { open: "`", close: "`", escape: "none" },
    ],
  },
};

/** Keywords after which a name is a type's, or a function's. */
const NAMES_TYPE = words("class interface struct enum trait type extends implements new record protocol extension impl union namespace");
const NAMES_FUNCTION = words("function def fn func fun");
/** Keywords that stand for a value, so a `/` or `<` after them is an operator. */
const VALUE_KEYWORDS = words("this self super");

/** What the scanner is inside of. */
type Place =
  /** Code, with the braces opened in it so far. */
  | { readonly kind: "code"; braces: number }
  | { readonly kind: "quoted"; readonly quote: Quote }
  /** Between the `<` and `>` of an element's tag. */
  | { readonly kind: "tag"; readonly isClosing: boolean }
  /** The text between an element's tags. */
  | { readonly kind: "element" };

const TAG_NAME = /[\p{L}_$][\p{L}\p{N}_$.:-]*/uy;
const ELEMENT_START = /<(?:\/?[\p{L}_$]|\/?>)/uy;
const TYPE_LIST_START = /<(?:const\s+)?[\p{L}_$][\p{L}\p{N}_$]*\s+extends\s/uy;
const INDENT = /[ \t]*/y;
const WORD_CHARACTER = /[\p{L}\p{N}_]/uy;

function scanCode(code: string, add: Add, syntax: Syntax): void {
  const { quotes, lineComments, blockComments } = syntax;
  // The characters worth comparing with the longer marks, so most characters cost one lookup.
  const markStarts = new Set([...lineComments, ...blockComments.map(([open]) => open), ...quotes.map((quote) => quote.open)].map((mark) => mark[0]));
  const places: Place[] = [{ kind: "code", braces: 0 }];
  /** Whether what came last is a value, so that a `/` or `<` now is an operator. */
  let afterValue = false;
  let lastWord = "";
  /** No regular expression closes before here. */
  let noRegexBefore = 0;
  /** The word that ends the text starting on the next line. */
  let textEndsAt = "";
  let i = 0;

  const scanQuoted = (from: number, contentFrom: number, quote: Quote) => {
    const { end, reason } = quotedEnd(code, contentFrom, quote);
    add("string", from, end);
    i = end;
    afterValue = true;
    if (reason !== "code") return;
    places.push({ kind: "quoted", quote }, { kind: "code", braces: 0 });
    i += 2;
    afterValue = false;
  };
  const openTag = () => {
    const isClosing = code[i + 1] === "/";
    places.push({ kind: "tag", isClosing });
    i += isClosing ? 2 : 1;
    const end = endOf(TAG_NAME, code, i);
    add("keyword", i, end);
    i = end;
  };

  while (i < code.length) {
    const place = places[places.length - 1]!;
    const char = code[i]!;

    if (place.kind === "quoted") {
      places.pop();
      scanQuoted(i, i, place.quote);
      continue;
    }
    if (place.kind === "element") {
      if (char === "{") {
        places.push({ kind: "code", braces: 0 });
        afterValue = false;
        i++;
      } else if (char === "<" && endOf(ELEMENT_START, code, i) > i) openTag();
      else i++;
      continue;
    }
    if (place.kind === "tag") {
      if (char === ">" || (char === "/" && code[i + 1] === ">")) {
        i += char === ">" ? 1 : 2;
        places.pop();
        if (char === ">" && !place.isClosing) places.push({ kind: "element" });
        else if (place.isClosing && places[places.length - 1]!.kind === "element") places.pop();
        afterValue = true;
      } else if (char === "{") {
        places.push({ kind: "code", braces: 0 });
        afterValue = false;
        i++;
      } else if (char === '"' || char === "'") {
        const end = endPast(code, char, i + 1);
        add("string", i, end);
        i = end;
      } else if (char === ",") {
        // `<T,>` lists types.
        places.pop();
      } else {
        const end = endOf(TAG_NAME, code, i);
        add("property", i, end);
        i = Math.max(end, i + 1);
      }
      continue;
    }

    if (char === "\n" && textEndsAt) {
      const end = heredocEnd(i + 1, textEndsAt);
      add("string", i + 1, end);
      i = end;
      textEndsAt = "";
      afterValue = true;
      continue;
    }
    // With such a text ahead, up to its line only.
    const space = endOf(textEndsAt ? INDENT : SPACE, code, i);
    if (space > i) {
      i = space;
      continue;
    }
    if (char === "<" && syntax.heredoc && !textEndsAt && endOf(syntax.heredoc, code, i) > i) {
      syntax.heredoc.lastIndex = i;
      textEndsAt = syntax.heredoc.exec(code)![2]!;
      add("string", i, syntax.heredoc.lastIndex);
      i = syntax.heredoc.lastIndex;
      afterValue = true;
      continue;
    }
    if (markStarts.has(char)) {
      if (lineComments.some((mark) => code.startsWith(mark, i))) {
        const end = lineEnd(code, i);
        add("comment", i, end);
        i = end;
        continue;
      }
      const block = blockComments.find(([open]) => code.startsWith(open, i));
      if (block) {
        const end = endPast(code, block[1], i + block[0].length);
        add("comment", i, end);
        i = end;
        continue;
      }
      const quote = quotes.find(({ open }) => code.startsWith(open, i));
      if (quote) {
        scanQuoted(i, i + quote.open.length, quote);
        continue;
      }
    }
    if (isDigit(char)) {
      const end = Math.max(endOf(NUMBER, code, i), i + 1);
      add("constant", i, end);
      i = end;
      afterValue = true;
      continue;
    }

    const word = endOf(WORD, code, i);
    if (word > i) {
      const text = code.slice(i, word);
      const kind = kindOfWord(text, i, word);
      if (kind) add(kind, i, word);
      afterValue = kind !== "keyword" || VALUE_KEYWORDS.has(text);
      lastWord = text;
      i = word;
      continue;
    }
    if (char === "@" && syntax.at) {
      let nameFrom = i + 1;
      if (code[nameFrom] === "@") nameFrom++;
      const end = endOf(WORD, code, nameFrom);
      if (end > nameFrom) {
        add(syntax.at, i, end);
        afterValue = syntax.at === "property";
        i = end;
        continue;
      }
    }
    if (char === "#" && syntax.hasDirectives) {
      const end = endOf(WORD, code, i + 1);
      add("keyword", i, end);
      i = end;
      continue;
    }
    if (char === "'" && syntax.isRust) {
      const end = code[i + 1] === "\\" ? quotedEnd(code, i + 1, single).end : code[i + 2] === "'" ? i + 3 : i;
      if (end > i) add("string", i, end);
      i = end > i ? end : i + 1;
      afterValue = true;
      continue;
    }
    if (char === "/" && syntax.hasRegex && !afterValue && i >= noRegexBefore) {
      const end = regexEnd(code, i + 1);
      if (end.isClosed) {
        add("string", i, end.at);
        i = end.at;
        afterValue = true;
        continue;
      }
      noRegexBefore = end.at;
    }
    if (char === "<" && syntax.hasElements && !afterValue && endOf(ELEMENT_START, code, i) > i && !(syntax.hasTypeLists && endOf(TYPE_LIST_START, code, i) > i)) {
      openTag();
      continue;
    }
    if (char === "{") place.braces++;
    if (char === "}" && place.braces > 0) place.braces--;
    else if (char === "}" && places.length > 1) places.pop();
    afterValue = char === ")" || char === "]";
    lastWord = "";
    i++;
  }

  /** Where the word that ends a text starting at `from` ends: the first on its line, and whole. */
  function heredocEnd(from: number, word: string): number {
    for (let line = from; line < code.length; line = lineEnd(code, line) + 1) {
      const start = endOf(INDENT, code, line);
      const end = start + word.length;
      if (code.startsWith(word, start) && endOf(WORD_CHARACTER, code, end) === end) return end;
    }
    return code.length;
  }

  function kindOfWord(text: string, from: number, to: number): CodeTokenKind | null {
    const before = code[from - 1];
    const next = code[to];
    const isCalled = next === "(";
    if (syntax.hasDollarVariables && text.startsWith("$")) return "property";
    // `a.default` is a member, whatever its name; `...rest` is not.
    if ((before === "." && code[from - 2] !== ".") || (before === ">" && code[from - 2] === "-")) return isCalled ? "function" : null;
    if (syntax.hasKeys && next === ":" && lastWord !== "case" && before !== "?" && text !== "default") return "property";
    const name = syntax.ignoresCase ? text.toLowerCase() : text;
    if (syntax.keywords.has(name)) return "keyword";
    if (syntax.constants.has(name)) return "constant";
    if (syntax.types.has(name)) return "type";
    if (NAMES_FUNCTION.has(lastWord)) return "function";
    if (NAMES_TYPE.has(lastWord)) return "type";
    if (isCalled || (syntax.isRust && next === "!" && code[to + 1] !== "=")) return "function";
    return !syntax.ignoresCase && /^\p{Lu}(?:$|.*\p{Ll})/u.test(text) ? "type" : null;
  }
}

/** Where a regular expression whose pattern starts at `at` ends with its flags, or how far it was looked for when it doesn't. */
function regexEnd(code: string, at: number): { readonly at: number; readonly isClosed: boolean } {
  let isInSet = false;
  let i = at;
  for (; i < code.length && code[i] !== "\n"; i++) {
    const char = code[i];
    if (char === "\\") i++;
    else if (char === "[") isInSet = true;
    else if (char === "]") isInSet = false;
    else if (char === "/" && !isInSet) return { at: endOf(WORD, code, i + 1), isClosed: true };
  }
  return { at: i, isClosed: false };
}

// ---- Markup, styles and settings ------------------------------------------------------------

function scanJson(code: string, add: Add): void {
  for (let i = 0; i < code.length; ) {
    const char = code[i]!;
    if (char === '"' || char === "'") {
      const { end } = quotedEnd(code, i + 1, char === '"' ? double : single);
      add(code[endOf(SPACE, code, end)] === ":" ? "property" : "string", i, end);
      i = end;
    } else if (isDigit(char) || (char === "-" && isDigit(code[i + 1]))) {
      const end = Math.max(endOf(NUMBER, code, char === "-" ? i + 1 : i), i + 1);
      add("constant", i, end);
      i = end;
    } else if (char === "/" && (code[i + 1] === "/" || code[i + 1] === "*")) {
      const end = code[i + 1] === "/" ? lineEnd(code, i) : endPast(code, "*/", i + 2);
      add("comment", i, end);
      i = end;
    } else {
      const end = endOf(WORD, code, i);
      if (end > i) add(code[endOf(SPACE, code, end)] === ":" ? "property" : "constant", i, end);
      i = Math.max(end, i + 1);
    }
  }
}

const ENTITY = /&#?\w{1,31};/y;
const MARKUP_NAME = /[\p{L}_:@#*v][\p{L}\p{N}_:.@#*-]*/uy;
const UNQUOTED = /[^\s"'=<>`]+/y;

/** HTML and XML. With `holdsCode`, what is in `<script>` and `<style>` is colored as JavaScript and CSS. */
function scanMarkup(code: string, add: Add, holdsCode: boolean): void {
  for (let i = 0; i < code.length; ) {
    const char = code[i]!;
    if (char === "&") {
      const end = endOf(ENTITY, code, i);
      add("constant", i, end);
      i = Math.max(end, i + 1);
      continue;
    }
    if (char !== "<") {
      i++;
      continue;
    }
    if (code.startsWith("<!--", i)) {
      const end = endPast(code, "-->", i + 4);
      add("comment", i, end);
      i = end;
      continue;
    }
    if (code[i + 1] === "!" || code[i + 1] === "?") {
      const end = code.startsWith("<![CDATA[", i) ? endPast(code, "]]>", i) : endPast(code, ">", i);
      add("comment", i, end);
      i = end;
      continue;
    }
    const isClosing = code[i + 1] === "/";
    const nameFrom = i + (isClosing ? 2 : 1);
    const nameTo = endOf(MARKUP_NAME, code, nameFrom);
    if (nameTo === nameFrom) {
      i++;
      continue;
    }
    add("keyword", nameFrom, nameTo);
    i = tagEnd(code, nameTo, add);
    const name = code.slice(nameFrom, Math.min(nameTo, nameFrom + 7)).toLowerCase();
    if (!holdsCode || isClosing || (name !== "script" && name !== "style") || code[i - 2] === "/") continue;
    const closing = name === "script" ? /<\/script/gi : /<\/style/gi;
    closing.lastIndex = i;
    const to = closing.exec(code)?.index ?? code.length;
    const from = i;
    const addInside: Add = (kind, start, end) => add(kind, from + start, from + end);
    if (name === "script") scanCode(code.slice(from, to), addInside, javascript);
    else scanCss(code.slice(from, to), addInside, false);
    i = to;
  }
}

/** Colors a tag's attributes from after its name, and returns where the tag ends. */
function tagEnd(code: string, at: number, add: Add): number {
  let isValue = false;
  for (let i = at; i < code.length; ) {
    const char = code[i]!;
    if (char === ">") return i + 1;
    if (char === "<") return i;
    if (char === '"' || char === "'") {
      const end = endPast(code, char, i + 1);
      add("string", i, end);
      i = end;
      isValue = false;
      continue;
    }
    const end = endOf(UNQUOTED, code, i);
    if (end > i && char !== "/") add(isValue ? "string" : "property", i, end);
    if (char === "=") isValue = true;
    else if (end > i) isValue = false;
    i = char === "/" ? i + 1 : Math.max(end, i + 1);
  }
  return code.length;
}

/** PHP between `<?php` and `?>`, HTML around it. Code with no `<?` in it is all PHP. */
function scanPhp(code: string, add: Add): void {
  let isPhp = !code.includes("<?");
  for (let i = 0; i < code.length; ) {
    const found = code.indexOf(isPhp ? "?>" : "<?", i);
    const to = found < 0 ? code.length : found;
    const from = i;
    const addHere: Add = (kind, start, end) => add(kind, from + start, from + end);
    if (isPhp) scanCode(code.slice(from, to), addHere, php);
    else scanMarkup(code.slice(from, to), addHere, true);
    if (found < 0) return;
    const markTo = isPhp ? to + 2 : code.startsWith("<?php", to) ? to + 5 : code[to + 2] === "=" ? to + 3 : to + 2;
    add("keyword", to, markTo);
    i = markTo;
    isPhp = !isPhp;
  }
}

const CSS_NAME = /[\p{L}_$%-][\p{L}\p{N}_$-]*/uy;
const CSS_HEX = /#[\da-fA-F]{3,8}\b/y;
const CSS_NUMBER = /-?(?:\d+(?:\.\d+)?|\.\d+)(?:%|[a-zA-Z]+)?/y;
const STATEMENT_END = /[{};]/g;

function scanCss(code: string, add: Add, hasLineComments: boolean): void {
  /** Where the statement being read ends, and whether it ends by opening a block, as a selector does. */
  let statementTo = -1;
  let isSelector = false;
  let isValue = false;
  for (let i = 0; i < code.length; ) {
    if (i > statementTo) {
      STATEMENT_END.lastIndex = i;
      const end = STATEMENT_END.exec(code);
      statementTo = end ? end.index : code.length;
      isSelector = end?.[0] === "{";
      isValue = false;
    }
    const char = code[i]!;
    if (char === "/" && (code[i + 1] === "*" || (hasLineComments && code[i + 1] === "/"))) {
      const end = code[i + 1] === "*" ? endPast(code, "*/", i + 2) : lineEnd(code, i);
      add("comment", i, end);
      i = end;
    } else if (char === '"' || char === "'") {
      const { end } = quotedEnd(code, i + 1, char === '"' ? double : single);
      add("string", i, end);
      i = end;
    } else if (char === "@") {
      const end = endOf(CSS_NAME, code, i + 1);
      add("keyword", i, end);
      i = end;
      isValue = true;
    } else if (isSelector && !isValue && (char === "." || char === "#")) {
      const end = endOf(CSS_NAME, code, i + 1);
      add("type", i, end);
      i = end;
    } else if (char === ":" && !isSelector) {
      isValue = true;
      i++;
    } else {
      const number = Math.max(endOf(CSS_HEX, code, i), endOf(CSS_NUMBER, code, i));
      // Read only when needed: in `-1-1-1…` a name would run to the end from each number.
      const name = number > i ? i : endOf(CSS_NAME, code, i);
      if (number > i) add("constant", i, number);
      else if (name > i) {
        const isVariable = char === "$" || code.startsWith("--", i);
        if (isVariable || (!isSelector && !isValue)) add("property", i, name);
        else if (code[name] === "(") add("function", i, name);
        else if (isSelector && !isValue) add(code[i - 1] === ":" ? "function" : "keyword", i, name);
      }
      i = Math.max(number > i ? number : name, i + 1);
    }
  }
}

const SETTING_WORD = /[^\s,[\]{}#"']+/y;
const SETTING_CONSTANT = /^(?:true|false|yes|no|on|off|null|~|[+-]?\.?\d[\w.:+-]*)$/i;

/** YAML and TOML (with INI): lines of a name and its value. */
function scanSettings(code: string, add: Add, language: "yaml" | "toml"): void {
  const isYaml = language === "yaml";
  const mark = isYaml ? ":" : "=";
  /** The indentation of the line that opened a `|` or `>` block, whose deeper lines are its text. */
  let textIndent = -1;
  /** An open `"""` or `'''`. */
  let openQuote = "";
  forEachLine(code, (lineFrom, to) => {
    if (openQuote) {
      const close = code.slice(lineFrom, to).indexOf(openQuote);
      add("string", lineFrom, close < 0 ? to : lineFrom + close + 3);
      if (close >= 0) openQuote = "";
      return;
    }
    let from = lineFrom;
    while (from < to && (code[from] === " " || code[from] === "\t")) from++;
    if (from === to) return;
    if (textIndent >= 0 && from - lineFrom > textIndent) return add("string", from, to);
    textIndent = -1;
    if (code[from] === "#" || (!isYaml && code[from] === ";")) return add("comment", from, to);
    if (!isYaml && code[from] === "[") return add("type", from, to);
    while (isYaml && code[from] === "-" && code[from + 1] === " ") {
      from += 2;
      while (code[from] === " ") from++;
    }
    const keyTo = keyEnd(from, to);
    if (keyTo > from) add("property", from, keyTo);
    let i = keyTo > from ? keyTo + 1 : from;
    while (i < to) {
      const char = code[i]!;
      if (char === "#" && (i === lineFrom || /\s/.test(code[i - 1]!))) return add("comment", i, to);
      if (char === '"' || char === "'") {
        const triple = char.repeat(3);
        if (!isYaml && code.startsWith(triple, i)) {
          const close = code.slice(i + 3, to).indexOf(triple);
          const end = close < 0 ? to : i + 6 + close;
          add("string", i, end);
          if (close < 0) openQuote = triple;
          i = end;
          continue;
        }
        const end = Math.min(quotedEnd(code, i + 1, char === '"' ? double : { ...single, escape: "doubled" }).end, to);
        add("string", i, end);
        i = end;
        continue;
      }
      const end = endOf(SETTING_WORD, code, i);
      if (end === i) {
        i++;
        continue;
      }
      if (isYaml && (char === "|" || char === ">") && end - i <= 3) textIndent = from - lineFrom;
      else if (isYaml && (char === "&" || char === "*" || char === "!")) add("type", i, end);
      else if (end - i <= 40 && SETTING_CONSTANT.test(code.slice(i, end))) add("constant", i, end);
      i = end;
    }
  });

  /** Where the name a line starts with ends, or `from` when it starts with none. */
  function keyEnd(from: number, to: number): number {
    const quote = code[from];
    let i = from;
    if (quote === '"' || quote === "'") i = quotedEnd(code, from + 1, quote === '"' ? double : single).end;
    for (; i < to; i++) {
      const char = code[i];
      if (char === "#" && code[i - 1] === " ") return from;
      if (char !== mark || (isYaml && i + 1 < to && code[i + 1] !== " ")) continue;
      while (i > from && code[i - 1] === " ") i--;
      return i;
    }
    return from;
  }
}

// ---- Shell, Markdown and the rest ------------------------------------------------------------

const shellKeywords = words("case do done elif else esac export fi for function if in local readonly return select set source then time unset until while");
/** Keywords after which a command starts. */
const BEFORE_COMMAND = words("do elif else if then time until while");
const SHELL_WORD = /[^\s;|&()<>"'`$#\\=]+/y;
const SHELL_VARIABLE = /\$(?:[\p{L}_][\p{L}\p{N}_]*|[\d@*#?$!-])/uy;
const HEREDOC = /<<-?[ \t]*(["']?)([\w.-]{1,64})\1/y;

function scanShell(code: string, add: Add): void {
  let startsCommand = true;
  /** The word that ends the text starting on the next line (`cat <<EOF`). */
  let textEndsAt = "";
  for (let i = 0; i < code.length; ) {
    const char = code[i]!;
    if (char === "\n") {
      startsCommand = true;
      i++;
      if (!textEndsAt) continue;
      const from = i;
      while (i < code.length) {
        const to = lineEnd(code, i);
        // Only a line about as long as the word is compared with it.
        const isLast = to - i <= textEndsAt.length + 64 && code.slice(i, to).trim() === textEndsAt;
        i = to;
        if (isLast) break;
        if (i < code.length) i++;
      }
      add("string", from, i);
      textEndsAt = "";
    } else if (char === " " || char === "\t" || char === "\r") i++;
    else if (char === "#" && (i === 0 || /[\s;(]/.test(code[i - 1]!))) {
      const end = lineEnd(code, i);
      add("comment", i, end);
      i = end;
    } else if (char === "'" || char === '"') {
      const { end } = quotedEnd(code, i + 1, { open: char, close: char, spansLines: true, escape: char === "'" ? "none" : "backslash" });
      add("string", i, end);
      i = end;
      startsCommand = false;
    } else if (char === "\\") {
      // Past the whole character after it: an emoji is two code units.
      i += (code.codePointAt(i + 1) ?? 0) > 0xffff ? 3 : 2;
    } else if (char === "$") {
      const end = endOf(SHELL_VARIABLE, code, i);
      add("property", i, end);
      i = Math.max(end, i + 1);
      startsCommand = code[i] === "(";
    } else if (char === "<" && endOf(HEREDOC, code, i) > i) {
      HEREDOC.lastIndex = i;
      textEndsAt = HEREDOC.exec(code)![2]!;
      const end = HEREDOC.lastIndex;
      add("string", i, end);
      i = end;
    } else {
      const end = endOf(SHELL_WORD, code, i);
      if (end === i) {
        startsCommand = char === ";" || char === "|" || char === "&" || char === "(" || char === "`";
        i++;
        continue;
      }
      const word = code.slice(i, end);
      const isAssignment = startsCommand && code[end] === "=";
      if (isAssignment) add("property", i, end);
      else if (shellKeywords.has(word) && (startsCommand || word === "in" || word === "do")) add("keyword", i, end);
      else if (startsCommand && word !== "{" && word !== "}" && char !== "[" && char !== "-") add("function", i, end);
      else if (char === "-" || /^\d+$/.test(word)) add("constant", i, end);
      startsCommand = BEFORE_COMMAND.has(word) || word === "{" || word === "!";
      i = end;
    }
  }
}

const DOCKER_INSTRUCTION = /[ \t]*[A-Z]{2,20}(?=[ \t])/y;

function scanDockerfile(code: string, add: Add): void {
  let continues = false;
  forEachLine(code, (from, to) => {
    const wordTo = continues ? from : endOf(DOCKER_INSTRUCTION, code, from);
    if (wordTo > from) add("keyword", from, wordTo);
    scanShell(code.slice(wordTo, to), (kind, start, end) => {
      if (kind !== "function") add(kind, wordTo + start, wordTo + end);
    });
    continues = code[to - 1] === "\\";
  });
}

const HEADING = / {0,3}#{1,6}(?=[ \t\n]|$)/y;
const FENCE = / {0,3}(?:`{3,}|~{3,})/y;
const LIST_MARK = /[ \t]*(?:[-*+]|\d{1,9}[.)])(?=[ \t])/y;

function scanMarkdown(code: string, add: Add): void {
  /** The character of an open code fence. */
  let fence = "";
  forEachLine(code, (from, to) => {
    const fenceTo = endOf(FENCE, code, from);
    const mark = fenceTo > from ? code[fenceTo - 1]! : "";
    if (fence || mark) {
      add("string", from, to);
      if (!fence) fence = mark;
      else if (mark === fence && code.slice(fenceTo, to).trim() === "") fence = "";
      return;
    }
    if (endOf(HEADING, code, from) > from) return add("keyword", from, to);
    if (code[from] === ">") return add("comment", from, to);
    let i = endOf(LIST_MARK, code, from);
    if (i > from) add("keyword", from, i);
    // The last closing marks of the line: past them, nothing that opens can close.
    const line = code.slice(from, to);
    const lastTick = from + line.lastIndexOf("`");
    const lastBracket = from + line.lastIndexOf(")");
    for (; i < to; i++) {
      const isCode = code[i] === "`";
      if (!isCode && !(code[i] === "]" && code[i + 1] === "(")) continue;
      const start = isCode ? i : i + 1;
      if (start >= (isCode ? lastTick : lastBracket)) continue;
      const close = code.indexOf(isCode ? "`" : ")", start + 1);
      add(isCode ? "string" : "property", start, close + 1);
      i = close;
    }
  });
}

function scanDiff(code: string, add: Add): void {
  forEachLine(code, (from, to) => {
    const isFileName = code.startsWith("+++", from) || code.startsWith("---", from) || code.startsWith("diff ", from) || code.startsWith("index ", from);
    if (isFileName) add("comment", from, to);
    else if (code.startsWith("@@", from)) add("function", from, to);
    else if (code[from] === "+") add("string", from, to);
    else if (code[from] === "-") add("property", from, to);
  });
}
