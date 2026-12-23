// Code split into colored parts, for each language, and in bounded time whatever the code holds.
import { describe, expect, it } from "vitest";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { codeLanguageOf, codeLanguages, type CodeLanguageId } from "../src/code-language.ts";
import { codeTokens } from "../src/code-tokens.ts";

/** What is colored, as `kind text`. */
const colored = (language: CodeLanguageId, code: string): string[] => codeTokens(code, language).map(({ kind, from, to }) => `${kind} ${code.slice(from, to)}`);

const samples: readonly [CodeLanguageId, string, readonly string[]][] = [
  ["javascript", "const n = a / 2 / 3; // it's", ["keyword const", "constant 2", "constant 3", "comment // it's"]],
  ["javascript", "x = /[/'\"]+/g.test(`a ${b(1)} '`)", ["string /[/'\"]+/g", "function test", "string `a ", "function b", "constant 1", "string  '`"]],
  ["javascript", "f({ default: 1, if: 2 }); a.class", ["function f", "keyword default", "constant 1", "property if", "constant 2"]],
  ["jsx", "return <b id=\"x\">it's {n < 1}</b>; // c", ["keyword return", "keyword b", "property id", 'string "x"', "constant 1", "keyword b", "comment // c"]],
  ["typescript", "class A<T> implements B { x: string }", ["keyword class", "type A", "type T", "keyword implements", "type B", "property x", "type string"]],
  ["tsx", "const f = <T,>(x: T) => 'a'", ["keyword const", "keyword T", "property x", "type T", "string 'a'"]],
  ["json", '{"a": [-1.5, true, "s"]}', ['property "a"', "constant -1.5", "constant true", 'string "s"']],
  ["html", "<!-- c --><a href='x' b>T &amp; it's</a>", ["comment <!-- c -->", "keyword a", "property href", "string 'x'", "property b", "constant &amp;", "keyword a"]],
  ["html", "<script>if (1) '</b>'</script><style>a{top:0}</style>", ["keyword script", "keyword if", "constant 1", "string '</b>'", "keyword script", "keyword style", "keyword a", "property top", "constant 0", "keyword style"]],
  ["xml", "<?xml version='1.0'?><a:b/>", ["comment <?xml version='1.0'?>", "keyword a:b"]],
  ["css", ".card > a:hover { --x: 1px; color: var(--x, #fff) }", ["type .card", "keyword a", "function hover", "property --x", "constant 1px", "property color", "function var", "property --x", "constant #fff"]],
  ["scss", "$a: 2; // c\n.b { c { d: $a } }", ["property $a", "constant 2", "comment // c", "type .b", "keyword c", "property d", "property $a"]],
  ["python", '@app\ndef f(x: int):\n  """it\'s\n  """ # c', ["function @app", "keyword def", "function f", "type int", 'string """it\'s\n  """', "comment # c"]],
  ["java", '@Override public String a() { return "x"; }', ["function @Override", "keyword public", "type String", "function a", "keyword return", 'string "x"']],
  ["kotlin", "fun a(): Int = 1", ["keyword fun", "function a", "type Int", "constant 1"]],
  ["swift", "let a: Int? = nil", ["keyword let", "type Int", "constant nil"]],
  ["c", "#include <a.h>\nint main() { return '\"'; }", ["keyword #include", "type int", "function main", "keyword return", "string '\"'"]],
  ["cpp", "std::string s = nullptr;", ["type string", "constant nullptr"]],
  ["csharp", 'var a = @"b\\"; // c', ["type var", 'string @"b\\"', "comment // c"]],
  ["go", "func (s *Srv) Run() error { return `\\` }", ["keyword func", "type Srv", "function Run", "type error", "keyword return", "string `\\`"]],
  ["rust", "fn f<'a>(x: &'a str) { println!('\\n', 'b') }", ["keyword fn", "function f", "type str", "function println", "string '\\n'", "string 'b'"]],
  ["php", "<b><?php echo $x->go(1); # c\n?></b>", ["keyword b", "keyword <?php", "keyword echo", "property $x", "function go", "constant 1", "comment # c", "keyword ?>", "keyword b"]],
  ["php", "return $a;", ["keyword return", "property $a"]],
  ["ruby", "def a\n  @b = /'/ # c\nend", ["keyword def", "function a", "property @b", "string /'/", "comment # c", "keyword end"]],
  ["bash", 'A=1\nif ls -a "$B"; then echo $C # c\nfi', ["property A", "constant 1", "keyword if", "function ls", "constant -a", 'string "$B"', "keyword then", "function echo", "property $C", "comment # c", "keyword fi"]],
  ["bash", "cat <<EOF\nit's\nEOF\nls", ["function cat", "string <<EOF", "string it's\nEOF", "function ls"]],
  ["sql", "select 'it''s' FROM t -- c", ["keyword select", "string 'it''s'", "keyword FROM", "comment -- c"]],
  ["yaml", "a: 1 # c\nb: |\n  it's: x\nc: http://x.y", ["property a", "constant 1", "comment # c", "property b", "string it's: x", "property c"]],
  ["toml", '[a]\nb = "c"\nd = """\ne"""\nf = true', ["type [a]", "property b", 'string "c"', "property d", 'string """', 'string e"""', "property f", "constant true"]],
  ["markdown", "# T\n- a `b` [c](d)\n```js\n# x\n```\n> q", ["keyword # T", "keyword -", "string `b`", "property (d)", "string ```js", "string # x", "string ```", "comment > q"]],
  ["dockerfile", "FROM a AS b\nRUN ls \\\n  -y # c", ["keyword FROM", "keyword RUN", "constant -y", "comment # c"]],
  ["diff", "@@ -1 @@\n-a\n+b\n c", ["function @@ -1 @@", "property -a", "string +b"]],
  ["text", "const a = 1", []],
  ["tsx", "const f = <T extends object>(x: T) => { return x; };\nconst a = 1", ["keyword const", "type T", "keyword extends", "type object", "property x", "type T", "keyword return", "keyword const", "constant 1"]],
  ["php", "$a = f(<<<EOT\nit's EOTs\n  EOT, 1);\nfunction b() {}", ["property $a", "function f", "string <<<EOT", "string it's EOTs\n  EOT", "constant 1", "keyword function", "function b"]],
  ["ruby", "a(<<~EOS, 1)\n  it's\nEOS\ndef b", ["function a", "string <<~EOS", "constant 1", "string   it's\nEOS", "keyword def", "function b"]],
  ["rust", "let a = r##\"a \"# b'\"##; let b = r\"\\\"; 1", ["keyword let", 'string r##"a "# b\'"##', "keyword let", 'string r"\\"', "constant 1"]],
  ["bash", "ls \\😀a", ["function ls"]],
];

describe("codeTokens", () => {
  it.each(samples)("%s: %s", (language, code, expected) => {
    expect(colored(language, code)).toEqual(expected);
  });

  it("covers every language offered", () => {
    expect(new Set(samples.map(([language]) => language))).toEqual(new Set(codeLanguages.map(({ id }) => id)));
  });

  // Openers with nothing to close them, deep nesting, and runs that a careless pattern would read over and over.
  const hostile = ["/*", "<!--", "'", '"', "`", "`${", "/[ ", "/ [", "<a ", "<a>", "<script>", "<style>", "</", "<?", "<?php ", "](", "[", "{", "}", "((", "<<A\n", "<<A ", "<<<A\n", "<<~A\nA", "<a extends ", "<const ", 'r##"', "&a", "&", "$", "${", "#", "a: ", "a:", "- ", ": |\n ", '"""', "'''", "```\n", "`\n", "](\n", "\\", "'\\", '@"', 'R"(', 'r#"', "=begin", "a", "A", "1", "1_", " ", "\t", "\n", ";", "\u00e9", "\ud83d", "a.", "a!", "FROM ", "RUN \\\n", "/[ RUN \\\n", "-1", "@", "@a", "--", "x{", "x:y;", "a=\"", "<a b='>"];
  const SIZE = 200_000;
  // One language for each way of reading code: the others differ in their words only.
  const readings: readonly CodeLanguageId[] = ["tsx", "cpp", "csharp", "rust", "ruby", "python", "sql", "json", "html", "php", "scss", "bash", "yaml", "toml", "markdown", "dockerfile", "diff"];

  it.each(readings)("stays within its time on any code: %s", (language) => {
    codeTokens(hostile.join(" ").repeat(20), language);
    for (const piece of hostile) {
      const code = piece.repeat(Math.ceil(SIZE / piece.length));
      const start = performance.now();
      codeTokens(code, language);
      // Most pieces take a few milliseconds: only one that is slow is timed again.
      if (performance.now() - start < timeBudgetMs() / 4) continue;
      expect(timeFastest(() => codeTokens(code, language)).ms, JSON.stringify(piece)).toBeLessThan(timeBudgetMs());
    }
  });

  it("gives parts in order, without overlap and inside the code, for any mix of pieces", () => {
    let seed = 7;
    const random = (below: number) => (seed = (seed * 48271) % 2147483647) % below;
    for (let run = 0; run < propertyRuns(); run++) {
      const code = Array.from({ length: 60 }, () => hostile[random(hostile.length)]).join(random(2) ? " " : "");
      for (const { id } of codeLanguages) {
        let at = 0;
        for (const { from, to } of codeTokens(code, id)) {
          expect(from, `${id}: ${JSON.stringify(code)}`).toBeGreaterThanOrEqual(at);
          expect(to).toBeGreaterThan(from);
          at = to;
        }
        expect(at).toBeLessThanOrEqual(code.length);
      }
    }
  });
});

describe("codeLanguageOf", () => {
  it("knows a language by any of its names, in any case", () => {
    expect(["js", "JavaScript", "TS", "c++", "sh", "yml"].map((name) => codeLanguageOf(name)?.id)).toEqual(["javascript", "javascript", "typescript", "cpp", "bash", "yaml"]);
  });

  it("knows nothing by other names, or by what isn't a name", () => {
    expect(["mermaid", "constructor", "__proto__", "", "x".repeat(1_000_000), null, 7, undefined].map((name) => codeLanguageOf(name))).toEqual(Array(8).fill(undefined));
  });
});
