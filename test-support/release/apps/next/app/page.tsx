// A server component: it reads Markdown on the server and hands the document to the editor.
import { defaultSchemaSpec } from "@molat/engine";
import { fromMarkdown } from "@molat/format";
import { Notes } from "./notes";

export const dynamic = "force-dynamic";

// The equations are far below what shows at first: what draws them loads when they come near.
const written = `# Notes

Hello

\`\`\`js
const answer = 42;
\`\`\`

${Array.from({ length: 60 }, (_, line) => `Line ${line + 1}`).join("\n\n")}

In a line: $E = mc^2$

$$
\\frac{1}{2}
$$
`;

export default function Page() {
  const read = fromMarkdown(written, defaultSchemaSpec);
  if (!read.ok) throw new Error(read.error.message);
  return <Notes doc={read.value} />;
}
