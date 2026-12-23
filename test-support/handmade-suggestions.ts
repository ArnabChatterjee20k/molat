// Documents put together by hand: every kind of suggestion on any block, naming any block, as no editor would make them.
import fc from "fast-check";
import type { Block, BlockSuggestion, Doc } from "../packages/engine/src/index.ts";

type Shape = { readonly type: string; readonly suggestion: BlockSuggestion | undefined; readonly children?: readonly Shape[]; readonly isEmpty?: boolean };

/** Quotes, lists and lines (some empty, the others with their id as text, like `<a>`), with suggestions on any of them. */
export function handmadeSuggestedDocs(): fc.Arbitrary<Doc> {
  const ids = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"];
  const suggestions = fc
    .record({ kind: fc.constantFrom("insert", "split", "join", "remove", "move", "set"), id: fc.constantFrom("s1", "s2", "s3"), names: fc.constantFrom(...ids), isMoved: fc.boolean() })
    .map(({ kind, id, names, isMoved }) => ({ kind: kind as BlockSuggestion["kind"], suggestion: id, author: { kind: "user", id: "ann" }, ...(kind === "split" || kind === "move" ? { from: names } : {}), ...(kind === "remove" && isMoved ? { moved: names } : {}), ...(kind === "set" ? { previous: { blockType: "paragraph" } } : {}) }));
  const { block: shapes } = fc.letrec<{ block: Shape; line: Shape; list: Shape; quote: Shape }>((tie) => ({
    block: fc.oneof({ maxDepth: 4 }, tie("line"), tie("list"), tie("quote")),
    line: fc.record({ type: fc.constantFrom("paragraph", "heading"), isEmpty: fc.boolean(), suggestion: fc.option(suggestions, { nil: undefined }) }),
    quote: fc.record({ type: fc.constant("blockquote"), suggestion: fc.option(suggestions, { nil: undefined }), children: fc.array(tie("block"), { minLength: 1, maxLength: 3 }) }),
    list: fc.record({
      type: fc.constant("bullet_list"),
      suggestion: fc.option(suggestions, { nil: undefined }),
      children: fc.array(fc.record({ type: fc.constant("list_item"), suggestion: fc.option(suggestions, { nil: undefined }), children: fc.array(tie("block"), { minLength: 1, maxLength: 3 }) }), { minLength: 1, maxLength: 3 }),
    }),
  }));
  return fc.array(shapes, { minLength: 1, maxLength: 5 }).map((roots): Doc => {
    let next = 0;
    const build = (shape: Shape): Block => {
      const id = ids[next] ?? `n${next}`;
      next++;
      const own = { id, type: shape.type, ...(shape.suggestion ? { suggestion: shape.suggestion } : {}) };
      return shape.children ? { ...own, children: shape.children.map(build) } : { ...own, content: shape.isEmpty ? [] : [{ text: `<${id}>` }] };
    };
    return { blocks: roots.map(build) };
  });
}
