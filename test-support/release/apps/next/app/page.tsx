// A server component: it reads Markdown on the server and hands the document to the editor.
import { defaultSchemaSpec } from "@molat/engine";
import { fromMarkdown } from "@molat/format";
import { Notes } from "./notes";

export const dynamic = "force-dynamic";

export default function Page() {
  const read = fromMarkdown("# Notes\n\nHello", defaultSchemaSpec);
  if (!read.ok) throw new Error(read.error.message);
  return <Notes doc={read.value} />;
}
