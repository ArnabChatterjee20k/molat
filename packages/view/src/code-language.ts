// The languages a code block can be colored in, and the names people give them. The coloring itself is in
// code-tokens.ts, which loads only once a document needs it.

/** A language code can be shown in. */
export interface CodeLanguage {
  /** What the picker writes as the block's `language`, and Markdown after the fence. */
  readonly id: string;
  readonly label: string;
  /** Other names for it, as found after a Markdown fence. */
  readonly aliases: readonly string[];
}

const language = <Id extends string>(id: Id, label: string, ...aliases: string[]) => ({ id, label, aliases });

const known = [
  language("text", "Plain text", "plain", "plaintext", "txt", "none"),
  language("c", "C", "h"),
  language("csharp", "C#", "c#", "cs"),
  language("cpp", "C++", "c++", "cc", "cxx", "hpp"),
  language("css", "CSS"),
  language("diff", "Diff", "patch"),
  language("dockerfile", "Dockerfile", "docker"),
  language("go", "Go", "golang"),
  language("html", "HTML", "htm", "xhtml", "vue", "svelte"),
  language("java", "Java"),
  language("javascript", "JavaScript", "js", "mjs", "cjs", "node"),
  language("json", "JSON", "jsonc", "json5"),
  language("jsx", "JSX"),
  language("kotlin", "Kotlin", "kt", "kts"),
  language("markdown", "Markdown", "md", "mdx"),
  language("php", "PHP"),
  language("python", "Python", "py", "python3"),
  language("ruby", "Ruby", "rb"),
  language("rust", "Rust", "rs"),
  language("scss", "SCSS", "sass", "less"),
  language("bash", "Shell", "sh", "shell", "zsh", "console", "shellscript"),
  language("sql", "SQL", "mysql", "postgres", "postgresql", "sqlite", "plsql"),
  language("swift", "Swift"),
  language("toml", "TOML", "ini", "conf", "properties"),
  language("typescript", "TypeScript", "ts", "mts", "cts"),
  language("tsx", "TSX"),
  language("xml", "XML", "svg", "xsd", "xsl", "plist"),
  language("yaml", "YAML", "yml"),
] as const;

export type CodeLanguageId = (typeof known)[number]["id"];

/** The languages code can be shown in, plain text first and the rest by label. */
export const codeLanguages: readonly (CodeLanguage & { readonly id: CodeLanguageId })[] = known;

const byName = new Map(codeLanguages.flatMap((one) => [one.id, ...one.aliases].map((name) => [name, one] as const)));
const LONGEST_NAME = Math.max(...[...byName.keys()].map((name) => name.length));

/** The language a block's `language` attr names, by any of its names in any case. Undefined for one not known here, which shows as plain text. */
export function codeLanguageOf(name: unknown): (CodeLanguage & { readonly id: CodeLanguageId }) | undefined {
  return typeof name === "string" && name.length <= LONGEST_NAME ? byName.get(name.toLowerCase()) : undefined;
}
