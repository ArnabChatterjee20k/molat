import { describe, expect, it } from "vitest";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import type { Actor, Block, Doc, Mark } from "@molat/engine";
import { exportDocx, importDocx, importDocxWithReview, type DocxSuggestion, type DocxThread } from "../src/index.ts";
import { commentKey } from "../src/docx/conventions.ts";
import { timeBudgetMs, timeFastestAsync } from "../../../test-support/time-budget.ts";
import { bold, buildDocx, doc, p, pngBytes, text, unzipText, withoutIds, wordNamespaces } from "./kit.ts";

const ana: Actor = { kind: "user", id: "u_ana" };
const bot: Actor = { kind: "agent", id: "a_editor", model: "claude", runId: "run-7" };
const comment = (thread: string): Mark => ({ type: "comment", attrs: { thread } });
const ins = (suggestion: string, author: Actor): Mark => ({ type: "insertion", attrs: { suggestion, author: { ...author } } });
const del = (suggestion: string, author: Actor): Mark => ({ type: "deletion", attrs: { suggestion, author: { ...author } } });
const authorName = (author: Actor) => (author.kind === "agent" ? "Molat Agent" : "Ana Lima");

/** Review ids made one after another: r1, r2… */
const counter = () => {
  let n = 0;
  return () => `r${++n}`;
};

/** The same value with thread and suggestion ids renamed. */
function renamed<T>(value: T, names: Readonly<Record<string, string>>): T {
  return JSON.parse(JSON.stringify(value), (key, field: unknown) =>
    (key === "thread" || key === "suggestion" || key === "id") && typeof field === "string" && Object.hasOwn(names, field) ? names[field] : field,
  ) as T;
}

const codeWithComment: Block = {
  id: "code",
  type: "code_block",
  attrs: { language: "ts" },
  content: [{ text: "let x = 1;", marks: [comment("t3")] }, { text: "\nlet y;" }],
};

const reviewed: Doc = doc(
  p(text("Plain "), text("commented", comment("t1")), text(" text "), text("old", del("s1", ana)), text("new", ins("s1", ana)), text(".")),
  p(text("Across ", comment("t2")), text("both", comment("t2"), ins("s2", bot))),
  p(text("paragraphs", comment("t2")), text(" end")),
  codeWithComment,
);

const threads: DocxThread[] = [
  {
    id: "t1",
    isResolved: false,
    comments: [
      { author: ana, body: "Why this word?", createdAt: Date.UTC(2026, 0, 2, 3, 4, 5) },
      { author: bot, body: "Suggested a better one.\nSee the change.", createdAt: Date.UTC(2026, 0, 2, 3, 5, 0, 250) },
    ],
  },
  { id: "t2", isResolved: true, comments: [{ author: bot, body: "Spans two paragraphs\twith a tab", createdAt: null }] },
  { id: "t3", isResolved: false, comments: [{ author: ana, body: "Code note", createdAt: Date.UTC(2026, 1, 1) }] },
];
const suggestions: DocxSuggestion[] = [
  { suggestion: "s1", createdAt: Date.UTC(2026, 0, 3, 9) },
  { suggestion: "s2", createdAt: Date.UTC(2026, 0, 4) },
];

describe("DOCX comments and tracked changes: round trip", () => {
  it("keeps threads with replies, suggestions, authors, dates and ranges", async () => {
    const file = await exportDocx(reviewed, { threads, suggestions, suggestionsAs: "markup", authorName });
    const back = await importDocxWithReview(file, { createReviewId: counter() });
    // Ids are made again on import: threads first, then suggestions in document order.
    const names = { t1: "r1", t2: "r2", t3: "r3", s1: "r4", s2: "r5" };
    expect(withoutIds(back.doc)).toEqual(withoutIds(renamed(reviewed, names)));
    expect(back.threads).toEqual(renamed(threads, names));
    expect(back.suggestions).toEqual(renamed(suggestions, names));
  });

  it("is stable: exporting the imported review gives the same bytes", async () => {
    const first = await exportDocx(reviewed, { threads, suggestions, suggestionsAs: "markup", authorName });
    const back = await importDocxWithReview(first);
    const second = await exportDocx(back.doc, { threads: back.threads, suggestions: back.suggestions, suggestionsAs: "markup", authorName });
    expect(second).toEqual(first);
  });

  it("writes Word's comment ranges, references and tracked changes", async () => {
    const input = doc(p(text("Plain "), text("commented", comment("t1")), text(" "), text("old", del("s1", ana)), text("new", ins("s1", ana))));
    const parts = unzipText(await exportDocx(input, { threads, suggestions, suggestionsAs: "markup", authorName }));
    const body = parts["word/document.xml"]!;
    expect(body).toContain(
      '<w:commentRangeStart w:id="0"/><w:commentRangeStart w:id="1"/><w:r><w:t xml:space="preserve">commented</w:t></w:r>' +
        '<w:commentRangeEnd w:id="0"/><w:r><w:commentReference w:id="0"/></w:r><w:commentRangeEnd w:id="1"/><w:r><w:commentReference w:id="1"/></w:r>',
    );
    expect(body).toContain('<w:del w:id="2" w:author="Ana Lima" w:date="2026-01-03T09:00:00Z"><w:r><w:delText xml:space="preserve">old</w:delText></w:r></w:del>');
    expect(body).toContain('<w:ins w:id="3" w:author="Ana Lima" w:date="2026-01-03T09:00:00Z"><w:r><w:t xml:space="preserve">new</w:t></w:r></w:ins>');
    expect(body).not.toContain("molat-end");
    expect(parts["word/comments.xml"]).toContain('<w:comment w:id="0" w:author="Ana Lima" w:date="2026-01-02T03:04:05Z" w:initials="AL">');
    expect(parts["word/comments.xml"]).toContain('<w:comment w:id="1" w:author="Molat Agent" w:date="2026-01-02T03:05:00.250Z" w:initials="MA">');
    expect(parts["word/commentsExtended.xml"]).toContain('<w15:commentEx w15:paraId="00000002" w15:paraIdParent="00000001" w15:done="0"/>');
    expect(parts["[Content_Types].xml"]).toContain('PartName="/word/comments.xml"');
    expect(parts["word/_rels/document.xml.rels"]).toContain('Target="comments.xml"');
    expect(parts["word/people.xml"]).toContain('w15:author="Ana Lima"');
  });

  it("keeps a comment on several stretches of text as one comment in Word, and reads the same stretches back", async () => {
    const input = doc(
      p(text("a", comment("t1")), text("b"), text("c", comment("t1"), comment("t2")), text("d", comment("t2")), text("e")),
      p(text("f", comment("t1")), text("g")),
      p(text("h", comment("t3"))),
      p(text("i"), text("j", comment("t3"))),
    );
    const together = doc(p(text("a", comment("t1"), comment("t2")), text("b"), text("c", comment("t1")), text("d"), text("e", comment("t2"))));
    const again = await importDocxWithReview(await exportDocx(together, { threads }), { createReviewId: counter() });
    expect(withoutIds(again.doc)).toEqual(withoutIds(renamed(together, { t1: "r1", t2: "r2" })));
    const file = await exportDocx(input, { threads });
    const body = unzipText(file)["word/document.xml"]!;
    // Thread t1 has a reply, which is a comment of its own.
    expect(body.match(/<w:commentRangeStart/g)).toHaveLength(4);
    expect([...body.matchAll(/<w:bookmarkStart w:id="(\d+)" w:name="([^"]+)"/g)].map(([, id, name]) => [body.split(`<w:bookmarkEnd w:id="${id}"/>`).length - 1, name!.replace(/_[0-9a-z]+$/, "")])).toEqual([
      [1, "_MolatComment_0_0"],
      [1, "_MolatComment_0_1"],
      [1, "_MolatComment_0_2"],
      [1, "_MolatComment_2_0"],
      [1, "_MolatComment_2_1"],
    ]);
    const back = await importDocxWithReview(file, { createReviewId: counter() });
    expect(withoutIds(back.doc)).toEqual(withoutIds(renamed(input, { t1: "r1", t2: "r2", t3: "r3" })));
  });

  it("keeps each comment on its own stretches when a program writes the bookmark before the comment's start", async () => {
    const input = doc(p(text("start ", comment("t2")), text("aa", comment("t2"), comment("t1")), text(" mid ", comment("t2")), text("bb", comment("t2"), comment("t1")), text(" end", comment("t2"))));
    const parts = unzipSync(await exportDocx(input, { threads }));
    const body = strFromU8(parts["word/document.xml"]!);
    const swapped = body.replace(/((?:<w:commentRangeStart w:id="\d+"\/>)+)(<w:bookmarkStart [^>]*\/>)/g, "$2$1");
    expect(swapped).not.toBe(body);
    const back = await importDocxWithReview(zipSync({ ...parts, "word/document.xml": strToU8(swapped) }), { createReviewId: counter() });
    const names = Object.fromEntries(back.threads.map(({ id, comments }) => [id, threads.find((thread) => thread.comments[0]!.body === comments[0]!.body)!.id]));
    expect(withoutIds(renamed(back.doc, names))).toEqual(withoutIds(input));
  });

  it("leaves out comment marks whose thread it was not given, and writes no comment parts", async () => {
    const parts = unzipText(await exportDocx(doc(p(text("a", comment("missing")), text("b", ins("s1", ana)))), { suggestionsAs: "markup" }));
    expect(parts["word/document.xml"]).not.toContain("commentRange");
    expect(parts["word/comments.xml"]).toBeUndefined();
    // Without a name callback an author is written by id.
    expect(parts["word/document.xml"]).toContain('<w:ins w:id="0" w:author="u_ana">');
  });
});

const commentsNs = wordNamespaces;
const w15 = 'xmlns:w15="http://schemas.microsoft.com/office/word/2012/wordml"';

function reviewDocx(body: string, comments?: string, extended?: string, people?: string): Uint8Array {
  const media: Record<string, Uint8Array> = {};
  const rels: Record<string, readonly [string, string]> = {};
  if (comments !== undefined) {
    media["word/comments.xml"] = strToU8(`<?xml version="1.0" encoding="UTF-8"?><w:comments ${commentsNs}>${comments}</w:comments>`);
    rels.rIdComments = ["comments", "comments.xml"];
  }
  if (extended !== undefined) {
    media["word/commentsExtended.xml"] = strToU8(`<?xml version="1.0" encoding="UTF-8"?><w15:commentsEx ${w15}>${extended}</w15:commentsEx>`);
    rels.rIdExtended = ["commentsExtended", "commentsExtended.xml"];
  }
  if (people !== undefined) {
    media["word/people.xml"] = strToU8(`<?xml version="1.0" encoding="UTF-8"?><w15:people ${w15}>${people}</w15:people>`);
    rels.rIdPeople = ["people", "people.xml"];
  }
  return buildDocx({ body, media, rels });
}

describe("DOCX comments and tracked changes: files from Word", () => {
  it("reads comments, replies, resolved threads, replacements and moves", async () => {
    const comments = `
<w:comment w:id="0" w:author="Jane Doe" w:date="2026-03-01T10:00:00Z" w:initials="JD"><w:p w14:paraId="1A2B3C01" w14:textId="1"><w:pPr><w:pStyle w:val="CommentText"/></w:pPr><w:r><w:rPr><w:rStyle w:val="CommentReference"/></w:rPr><w:annotationRef/></w:r><w:r><w:t>Is this right?</w:t></w:r></w:p></w:comment>
<w:comment w:id="1" w:author="Sam" w:date="2026-03-01T11:30:00Z"><w:p w14:paraId="1A2B3C02"><w:r><w:annotationRef/></w:r><w:r><w:t>Yes</w:t></w:r></w:p><w:p w14:paraId="1A2B3C03"><w:r><w:t>checked twice</w:t></w:r></w:p></w:comment>
<w:comment w:id="2" w:author="Sam" w:date="2026-03-02T08:00:00"><w:p w14:paraId="1A2B3C04"><w:r><w:t>Point comment</w:t></w:r></w:p></w:comment>`;
    const extended = `<w15:commentEx w15:paraId="1A2B3C01" w15:done="1"/><w15:commentEx w15:paraId="1A2B3C03" w15:paraIdParent="1A2B3C01" w15:done="0"/><w15:commentEx w15:paraId="1A2B3C04" w15:done="0"/>`;
    const body = `
<w:p><w:r><w:t xml:space="preserve">The </w:t></w:r><w:commentRangeStart w:id="0"/><w:commentRangeStart w:id="1"/><w:r><w:t>quick</w:t></w:r></w:p>
<w:p><w:r><w:t>fox</w:t></w:r><w:commentRangeEnd w:id="0"/><w:r><w:rPr><w:rStyle w:val="CommentReference"/></w:rPr><w:commentReference w:id="0"/></w:r><w:commentRangeEnd w:id="1"/><w:r><w:commentReference w:id="1"/></w:r><w:r><w:t xml:space="preserve"> jumps</w:t></w:r><w:r><w:commentReference w:id="2"/></w:r></w:p>
<w:p><w:del w:id="10" w:author="Jane Doe" w:date="2026-03-03T09:00:00Z"><w:r><w:delText>slow</w:delText></w:r></w:del><w:ins w:id="11" w:author="Jane Doe" w:date="2026-03-03T09:00:00Z"><w:r><w:rPr><w:b/></w:rPr><w:t>fast</w:t></w:r></w:ins><w:r><w:t xml:space="preserve"> and </w:t></w:r><w:moveFrom w:id="12" w:author="Sam" w:date="2026-03-04T00:00:00Z"><w:r><w:delText>moved</w:delText></w:r></w:moveFrom><w:ins w:id="13" w:author="Sam"><w:r><w:t>!</w:t></w:r></w:ins><w:commentRangeStart w:id="99"/><w:commentRangeEnd w:id="5"/><w:r><w:t xml:space="preserve"> done</w:t></w:r></w:p>`;
    const result = await importDocxWithReview(reviewDocx(body, comments, extended), { createReviewId: counter() });
    const jane: Actor = { kind: "user", id: "Jane Doe" };
    const sam: Actor = { kind: "user", id: "Sam" };
    expect(withoutIds(result.doc)).toEqual([
      { type: "paragraph", content: [text("The "), text("quick", comment("r1"))] },
      { type: "paragraph", content: [text("fox", comment("r1")), text(" jumps")] },
      {
        type: "paragraph",
        content: [
          text("slow", del("r3", jane)),
          text("fast", bold, ins("r3", jane)),
          text(" and "),
          text("moved", del("r4", sam)),
          text("!", ins("r5", sam)),
          text(" done"),
        ],
      },
    ]);
    expect(result.threads).toEqual([
      {
        id: "r1",
        isResolved: true,
        comments: [
          { author: jane, body: "Is this right?", createdAt: Date.UTC(2026, 2, 1, 10) },
          { author: sam, body: "Yes\nchecked twice", createdAt: Date.UTC(2026, 2, 1, 11, 30) },
        ],
      },
      // A comment on a point has no range, so no text carries its mark.
      { id: "r2", isResolved: false, comments: [{ author: sam, body: "Point comment", createdAt: Date.UTC(2026, 2, 2, 8) }] },
    ]);
    expect(result.suggestions).toEqual([
      { suggestion: "r3", createdAt: Date.UTC(2026, 2, 3, 9) },
      { suggestion: "r4", createdAt: Date.UTC(2026, 2, 4) },
      { suggestion: "r5", createdAt: null },
    ]);
  });

  it("suggests to remove or insert the pictures that Track Changes shows as deleted, moved away or inserted (#606)", async () => {
    const drawing = `<w:drawing><wp:inline><wp:extent cx="9525" cy="9525"/><wp:docPr id="1" name="P"/><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:blipFill><a:blip r:embed="rIdImg"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing>`;
    const vml = `<w:pict><v:shape style="width:10pt;height:10pt"><v:imagedata r:id="rIdImg"/></v:shape></w:pict>`;
    const body =
      `<w:p><w:r><w:t xml:space="preserve">Before </w:t></w:r><w:del w:id="1" w:author="Jane"><w:r>${drawing}</w:r><w:r><w:delText>gone</w:delText></w:r></w:del></w:p>` +
      `<w:p><w:ins w:id="2" w:author="Jane"><w:r>${drawing}</w:r></w:ins></w:p>` +
      `<w:p><w:moveFrom w:id="3" w:author="Jane"><w:r>${vml}</w:r></w:moveFrom></w:p>`;
    let uploads = 0;
    const result = await importDocxWithReview(buildDocx({ body, rels: { rIdImg: ["image", "media/image1.png"] }, media: { "word/media/image1.png": pngBytes } }), {
      createReviewId: counter(),
      uploadImage: () => {
        uploads++;
        return "https://cdn.example.com/p.png";
      },
    });
    expect(result.doc.blocks.map((block) => [block.type, block.suggestion?.kind, block.suggestion?.suggestion])).toEqual([["paragraph", undefined, undefined], ["image", "remove", "r1"], ["paragraph", undefined, undefined], ["image", "insert", "r1"], ["image", "remove", "r2"]]);
    expect(result.doc.blocks[0]!.content).toEqual([text("Before ")]);
    expect(result.doc.blocks[2]!.content).toEqual([text("gone", del("r1", { kind: "user", id: "Jane" }))]);
    // The same picture is uploaded once.
    expect(uploads).toBe(1);
  });

  it("reads Molat's actors from people.xml and falls back to the name for anything else", async () => {
    const comments = `<w:comment w:id="0" w:author="Bot"><w:p><w:r><w:t>a</w:t></w:r></w:p></w:comment><w:comment w:id="1" w:author="Fake"><w:p><w:r><w:t>b</w:t></w:r></w:p></w:comment><w:comment w:id="2" w:author="${"n".repeat(300)}"><w:p><w:r><w:t>c</w:t></w:r></w:p></w:comment><w:comment w:id="3" w:author="  "><w:p/></w:comment>`;
    const people =
      `<w15:person w15:author="Bot"><w15:presenceInfo w15:providerId="Molat" w15:userId="{&quot;kind&quot;:&quot;agent&quot;,&quot;id&quot;:&quot;b1&quot;,&quot;model&quot;:&quot;m&quot;}"/></w15:person>` +
      `<w15:person w15:author="Fake"><w15:presenceInfo w15:providerId="Molat" w15:userId="{&quot;kind&quot;:&quot;root&quot;,&quot;id&quot;:&quot;x&quot;}"/></w15:person>`;
    const result = await importDocxWithReview(reviewDocx("<w:p/>", comments, undefined, people));
    expect(result.threads.map((thread) => thread.comments[0]!.author)).toEqual([
      { kind: "agent", id: "b1", model: "m" },
      { kind: "user", id: "Fake" },
      { kind: "user", id: "n".repeat(256) },
      { kind: "user", id: "Unknown" },
    ]);
  });

  it("keeps comments and suggestions on code", async () => {
    const input = doc(codeWithComment, { id: "c2", type: "code_block", attrs: { language: null }, content: [text("a", del("s1", ana)), text("b", ins("s1", ana))] });
    // Only the thread the document anchors is written, so it is the first id made on import.
    const back = await importDocxWithReview(await exportDocx(input, { threads, suggestionsAs: "markup" }), { createReviewId: counter() });
    expect(withoutIds(back.doc)).toEqual(withoutIds(renamed(input, { t3: "r1", s1: "r2" })));
  });
});

describe("DOCX comments and tracked changes: hostile files", () => {
  const timed = async (file: Uint8Array) => {
    // Warm up on the same input, so the timing measures the import rather than JIT start-up.
    await importDocxWithReview(file).catch(() => undefined);
    const { ms } = await timeFastestAsync(() => importDocxWithReview(file).catch((error: unknown) => error));
    expect(ms).toBeLessThan(timeBudgetMs());
  };

  it("refuses more comments than maxComments, quickly", async () => {
    const comments = Array.from({ length: 10_001 }, (_, i) => `<w:comment w:id="${i}"/>`).join("");
    const file = reviewDocx("<w:p/>", comments);
    await expect(importDocxWithReview(file)).rejects.toMatchObject({ name: "DocxImportError", code: "too_large" });
    await timed(file);
  });

  it("reads a large comments part in bounded time and cuts long comment text", async () => {
    const comments =
      Array.from({ length: 9_000 }, (_, i) => `<w:comment w:id="${i}" w:author="A${i % 7}"><w:p><w:r><w:t>comment number ${i}</w:t></w:r></w:p></w:comment>`).join("") +
      `<w:comment w:id="long"><w:p><w:r><w:t>${"x".repeat(300_000)}</w:t></w:r></w:p></w:comment>`;
    const body = `<w:p>${Array.from({ length: 9_000 }, (_, i) => `<w:commentRangeStart w:id="${i}"/><w:r><w:t>t</w:t></w:r><w:commentRangeEnd w:id="${i}"/>`).join("")}</w:p>`;
    const file = reviewDocx(body, comments);
    const result = await importDocxWithReview(file);
    expect(result.threads).toHaveLength(9_001);
    expect(result.threads[9_000]!.comments[0]!.body).toHaveLength(10_000);
    await timed(file);
  });

  it("caps open comment ranges when starts are never closed", async () => {
    const comments = Array.from({ length: 5_000 }, (_, i) => `<w:comment w:id="${i}"><w:p><w:r><w:t>c</w:t></w:r></w:p></w:comment>`).join("");
    const markers =
      Array.from({ length: 5_000 }, (_, i) => `<w:commentRangeStart w:id="${i}"/>`).join("") +
      Array.from({ length: 5_000 }, (_, i) => `<w:commentRangeStart w:id="u${i}"/><w:commentRangeEnd w:id="v${i}"/>`).join("");
    const body = `<w:p>${markers}${'<w:r><w:t>x</w:t></w:r>'.repeat(20_000)}</w:p><w:p>${'<w:r><w:rPr><w:b/></w:rPr><w:t>b</w:t></w:r><w:r><w:t>p</w:t></w:r>'.repeat(10_000)}</w:p>`;
    const file = reviewDocx(body, comments);
    const result = await importDocxWithReview(file);
    const content = result.doc.blocks[0]!.content!;
    expect(content).toHaveLength(1);
    expect(content[0]!.marks).toHaveLength(50);
    // Runs that differ only in formatting stay apart, each with the open ranges' marks.
    const mixed = result.doc.blocks[1]!.content!;
    expect(mixed).toHaveLength(20_000);
    expect(mixed[0]!.marks).toHaveLength(51);
    await timed(file);
  });

  it("reads deeply nested tracked changes in bounded time, and refuses nesting past the XML depth limit", async () => {
    const depth = 240;
    const nested = (inner: string) => {
      let xml = inner;
      for (let level = 0; level < depth; level++) xml = level % 2 === 0 ? `<w:ins w:author="a">${xml}</w:ins>` : `<w:del w:author="b">${xml}</w:del>`;
      return xml;
    };
    const body = `<w:p>${nested("<w:r><w:t>deep</w:t></w:r>")}</w:p>`.repeat(50);
    const deepComment = `<w:comment w:id="0">${"<w:customXml>".repeat(200)}<w:p><w:r><w:t>inside</w:t></w:r></w:p>${"</w:customXml>".repeat(200)}</w:comment>`;
    const file = reviewDocx(body, deepComment);
    const result = await importDocxWithReview(file);
    for (const block of result.doc.blocks) expect(block.content![0]!.marks!.map((mark) => mark.type)).toEqual(["insertion", "deletion"]);
    expect(result.threads[0]!.comments[0]!.body).toBe("inside");
    await timed(file);

    const tooDeep = reviewDocx("<w:p/>", `<w:comment w:id="0">${"<w:customXml>".repeat(400)}${"</w:customXml>".repeat(400)}</w:comment>`);
    await expect(importDocxWithReview(tooDeep)).rejects.toMatchObject({ name: "DocxImportError", code: "invalid_xml" });
  });

  it("joins long and looping reply chains in linear time", async () => {
    const count = 10_000;
    const paraId = (i: number) => (i + 1).toString(16).toUpperCase().padStart(8, "0");
    const comments = Array.from({ length: count }, (_, i) => `<w:comment w:id="${i}"><w:p w14:paraId="${paraId(i)}"><w:r><w:t>${i}</w:t></w:r></w:p></w:comment>`).join("");
    // Each comment replies to the one after it, so the first comment of the thread is listed last; the last two also loop.
    const extended =
      Array.from({ length: count - 1 }, (_, i) => `<w15:commentEx w15:paraId="${paraId(i)}" w15:paraIdParent="${paraId(i + 1)}"/>`).join("") +
      `<w15:commentEx w15:paraId="${paraId(count - 1)}" w15:paraIdParent="${paraId(count - 2)}"/>`;
    const file = reviewDocx("<w:p/>", comments, extended);
    const result = await importDocxWithReview(file);
    expect(result.threads).toHaveLength(1);
    expect(result.threads[0]!.comments).toHaveLength(count);
    await timed(file);
  });
});

describe("DOCX tracked paragraphs: files from Word", () => {
  const jane: Actor = { kind: "user", id: "Jane" };
  const by = `w:author="Jane" w:date="2026-03-01T10:00:00Z"`;
  const run = (value: string, name = "t") => `<w:r><w:${name} xml:space="preserve">${value}</w:${name}></w:r>`;
  const marked = (kind: string, props = "") => `<w:pPr>${props}<w:rPr><w:${kind} w:id="1" ${by}/></w:rPr></w:pPr>`;
  /** Each block as `type kind text`, indented by its depth. */
  const read = async (body: string, numbering?: string) => {
    const { doc: result, suggestions: found } = await importDocxWithReview(buildDocx({ body, ...(numbering ? { numbering } : {}) }), { createReviewId: counter() });
    const names = new Map<string, number>();
    const lines: string[] = [];
    const visit = (block: Block, depth: number): void => {
      names.set(block.id, names.size);
      const { suggestion } = block;
      if (suggestion) expect(suggestion.author).toEqual(jane);
      const inner = (block.content ?? []).map((inline) => `${"text" in inline ? inline.text : ""}${inline.marks?.length ? `(${inline.marks.map((mark) => mark.type).join()})` : ""}`).join("");
      lines.push(`${"  ".repeat(depth)}${[`${block.type}${block.attrs?.level ?? ""}`, suggestion && `[${suggestion.kind}${suggestion.moved ? " place" : ""}${suggestion.holdsKept ? " holds" : ""}${suggestion.previous ? ` ${suggestion.previous.blockType}` : ""} ${suggestion.suggestion}]`, inner].filter(Boolean).join(" ")}`);
      block.children?.forEach((child) => visit(child, depth + 1));
    };
    result.blocks.forEach((block) => visit(block, 0));
    return { lines, found };
  };
  const bullets = `<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:numFmt w:val="bullet"/></w:lvl></w:abstractNum><w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num><w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num>`;
  const numbered = (numId: number) => `<w:numPr><w:ilvl w:val="0"/><w:numId w:val="${numId}"/></w:numPr>`;

  it("reads a paragraph split with Enter, and one added after another", async () => {
    // Word marks the first half's end as inserted.
    expect((await read(`<w:p>${marked("ins")}${run("First ")}</w:p><w:p>${run("half")}</w:p>`)).lines).toEqual(["paragraph First ", "paragraph [split r1] half"]);
    // Enter at the end of a line and typing: the old mark moves on to the new line.
    expect((await read(`<w:p>${marked("ins")}${run("Old")}</w:p><w:p><w:ins w:id="2" ${by}>${run("new")}</w:ins></w:p>`)).lines).toEqual(["paragraph Old", "paragraph [insert r1] new"]);
    expect((await read(`<w:p>${run("Old")}</w:p><w:p>${marked("ins")}<w:ins w:id="2" ${by}>${run("new")}</w:ins></w:p><w:p>${run("Next")}</w:p>`)).lines).toEqual(["paragraph Old", "paragraph [insert r1] new", "paragraph Next"]);
  });

  it("reads removed paragraphs, and lines joined by removing the break between them", async () => {
    const deleted = (value: string) => `<w:p>${marked("del")}<w:del w:id="2" ${by}>${run(value, "delText")}</w:del></w:p>`;
    expect((await read(`${deleted("One")}${deleted("Two")}<w:p>${run("Three")}</w:p>`)).lines).toEqual(["paragraph [remove r1] One", "paragraph [remove r1] Two", "paragraph Three"]);
    expect((await read(`<w:p>${marked("del")}${run("One")}</w:p><w:p>${run("Two")}</w:p>`)).lines).toEqual(["paragraph One", "paragraph [join r1] Two"]);
  });

  it("reads a changed style and kind of list, and leaves tracked formatting alone", async () => {
    const changed = (now: string, before: string) => `<w:pPr>${now}<w:pPrChange w:id="1" ${by}><w:pPr>${before}</w:pPr></w:pPrChange></w:pPr>`;
    const { lines, found } = await read(
      `<w:p>${changed(`<w:pStyle w:val="Heading2"/>`, "")}${run("Now a heading")}</w:p><w:p>${changed(`<w:jc w:val="center"/>`, "")}${run("Centered")}</w:p>` +
        `<w:p>${changed(numbered(2), numbered(1))}${run("a")}</w:p><w:p>${changed(numbered(2), numbered(1))}${run("b")}</w:p>`,
      bullets,
    );
    expect(lines).toEqual(["heading2 [set paragraph r1] Now a heading", "paragraph Centered", "ordered_list [set bullet_list r2]", "  list_item", "    paragraph a", "  list_item", "    paragraph b"]);
    expect(found).toEqual(["r1", "r2"].map((suggestion) => ({ suggestion, createdAt: Date.UTC(2026, 2, 1, 10) })));
  });

  it("reads a moved paragraph as a move, and one that was changed by hand as a removal and an insertion of one suggestion", async () => {
    const moved = (there: string, here: string) =>
      `<w:moveFromRangeStart w:id="7" w:name="move1" ${by}/><w:p>${marked("moveFrom")}<w:moveFrom w:id="2" ${by}>${run(there)}</w:moveFrom></w:p><w:moveFromRangeEnd w:id="7"/><w:p>${run("Between")}</w:p>` +
      `<w:moveToRangeStart w:id="8" w:name="move1" ${by}/><w:p>${marked("moveTo")}<w:moveTo w:id="3" ${by}>${run(here)}</w:moveTo></w:p><w:moveToRangeEnd w:id="8"/><w:p>${run("End")}</w:p>`;
    expect((await read(moved("Moved", "Moved"))).lines).toEqual(["paragraph [remove place r1]", "paragraph Between", "paragraph [move r1] Moved", "paragraph End"]);
    expect((await read(moved("Moved", "Other"))).lines).toEqual(["paragraph [remove r1] Moved", "paragraph Between", "paragraph [insert r1] Other", "paragraph End"]);
  });

  it("keeps a comment on text that was moved away", async () => {
    const comments = strToU8(`<?xml version="1.0"?><w:comments ${wordNamespaces}><w:comment w:id="0"><w:p>${run("Why?")}</w:p></w:comment></w:comments>`);
    const body =
      `<w:p>${marked("moveFrom")}<w:moveFromRangeStart w:id="7" w:name="m"/><w:commentRangeStart w:id="0"/><w:moveFrom w:id="2" ${by}>${run("Moved")}</w:moveFrom><w:commentRangeEnd w:id="0"/><w:moveFromRangeEnd w:id="7"/></w:p>` +
      `<w:p>${marked("moveTo")}<w:moveToRangeStart w:id="8" w:name="m"/><w:moveTo w:id="3" ${by}>${run("Moved")}</w:moveTo><w:moveToRangeEnd w:id="8"/></w:p><w:p>${run("End")}</w:p>`;
    const result = await importDocxWithReview(buildDocx({ body, media: { "word/comments.xml": comments }, rels: { rIdC: ["comments", "comments.xml"] } }), { createReviewId: counter() });
    expect(result.doc.blocks.map(({ suggestion, content }) => [suggestion?.kind, content])).toEqual([
      ["remove", [text("Moved", comment("r1"))]],
      ["insert", [text("Moved")]],
      [undefined, [text("End")]],
    ]);
  });

  it("reads a table whose rows are all new or removed as a new or removed table", async () => {
    const row = (kind: string) => `<w:tr><w:trPr><w:${kind} w:id="1" ${by}/></w:trPr><w:tc><w:p>${marked(kind)}<w:${kind} w:id="2" ${by}>${run("x", kind === "del" ? "delText" : "t")}</w:${kind}></w:p></w:tc></w:tr>`;
    for (const [kind, block] of [["ins", "insert"], ["del", "remove"]] as const) {
      const { lines } = await read(`<w:tbl>${row(kind)}${row(kind)}</w:tbl><w:p/>`);
      expect(lines.filter((line) => /\[|\(/.test(line))).toEqual([`table [${block} r1]`]);
    }
    // One new row can't be suggested, so its text is.
    const { lines } = await read(`<w:tbl><w:tr><w:tc><w:p>${run("old")}</w:p></w:tc></w:tr>${row("ins")}</w:tbl><w:p/>`);
    expect(lines.filter((line) => line.includes("x"))).toEqual(["      paragraph x(insertion)"]);
  });
});

describe("DOCX moves and emptied documents", () => {
  const by = `w:author="Jane"`;
  const range = (kind: "From" | "To", inner: string) => `<w:move${kind}RangeStart w:id="${kind}" w:name="m"/>${inner}<w:move${kind}RangeEnd w:id="${kind}"/>`;
  const moved = (kind: "From" | "To", inner: string) => `<w:p><w:pPr><w:rPr><w:move${kind} ${by}/></w:rPr></w:pPr><w:move${kind} ${by}><w:r>${inner}</w:r></w:move${kind}></w:p>`;

  it("keeps both places of a move when only one of them is bold, so rejecting it gives the bold text", async () => {
    const between = `<w:p><w:r><w:t>Between</w:t></w:r></w:p>`;
    const bold = `<w:rPr><w:b/></w:rPr>`;
    const [there, , here] = (await importDocx(buildDocx({ body: range("From", moved("From", `${bold}<w:t>Moved</w:t>`)) + between + range("To", moved("To", `<w:t>Moved</w:t>`)) }))).blocks;
    expect([there!.suggestion!.kind, there!.content]).toEqual(["remove", [{ text: "Moved", marks: [{ type: "bold" }] }]]);
    expect([here!.suggestion!.kind, here!.suggestion!.suggestion]).toEqual(["insert", there!.suggestion!.suggestion]);
    const both = (await importDocx(buildDocx({ body: range("From", moved("From", `${bold}<w:t>Moved</w:t>`)) + between + range("To", moved("To", `${bold}<w:t>Moved</w:t>`)) }))).blocks;
    expect(both[2]!.suggestion).toMatchObject({ kind: "move", from: both[0]!.id });
  });

  it("gives an empty paragraph when all there is was new and removed", async () => {
    const { blocks } = await importDocx(buildDocx({ body: `<w:p><w:pPr><w:rPr><w:ins ${by}/><w:del ${by}/></w:rPr></w:pPr></w:p>` }));
    expect(withoutIds({ blocks })).toEqual([{ type: "paragraph", content: [] }]);
  });

  it("reads one large picture that is moved many times in bounded time", async () => {
    const picture = `<w:pict><v:shape style="width:10pt;height:10pt"><v:imagedata r:id="rIdImg"/></v:shape></w:pict>`;
    const large = new Uint8Array(2_000_000);
    large.set(pngBytes);
    const file = buildDocx({
      body: range("From", moved("From", picture).repeat(800)) + `<w:p><w:r><w:t>Between</w:t></w:r></w:p>` + range("To", moved("To", picture).repeat(800)),
      rels: { rIdImg: ["image", "media/image1.png"] },
      media: { "word/media/image1.png": large },
    });
    const { blocks } = await importDocx(file);
    expect(blocks.filter((block) => block.type === "image" && block.suggestion?.kind === "move")).toHaveLength(800);
    const { ms } = await timeFastestAsync(() => importDocx(file));
    expect(ms).toBeLessThan(timeBudgetMs());
  });
});

describe("DOCX tracked paragraphs: hostile files", () => {
  const timed = async (body: string) => {
    const file = buildDocx({ body });
    await importDocxWithReview(file);
    const { ms } = await timeFastestAsync(() => importDocxWithReview(file));
    expect(ms).toBeLessThan(timeBudgetMs());
  };
  const change = `w:author="a"`;

  it.each<[string, string]>([
    ["paragraphs that are all to join the next", `<w:p><w:pPr><w:rPr><w:ins ${change}/><w:del ${change}/></w:rPr></w:pPr><w:r><w:t>x</w:t></w:r></w:p>`.repeat(3_000)],
    ["empty paragraphs that are new and removed", `<w:p><w:pPr><w:rPr><w:ins ${change}/><w:del ${change}/></w:rPr></w:pPr></w:p>`.repeat(4_000)],
    ["moves that name each other's range", Array.from({ length: 1_500 }, (_, i) => `<w:moveFromRangeStart w:id="${i}" w:name="m${i % 7}"/><w:p><w:pPr><w:rPr><w:moveFrom ${change}/></w:rPr></w:pPr><w:moveFrom ${change}><w:r><w:t>x</w:t></w:r></w:moveFrom></w:p><w:moveToRangeStart w:id="${i}" w:name="m${(i + 1) % 7}"/><w:p><w:pPr><w:rPr><w:moveTo ${change}/></w:rPr></w:pPr><w:moveTo ${change}><w:r><w:t>x</w:t></w:r></w:moveTo></w:p>`).join("")],
    ["ranges of moves that never end", `<w:p>${Array.from({ length: 6_000 }, (_, i) => `<w:moveToRangeStart w:id="${i}" w:name="m${i}"/><w:moveTo ${change}><w:r><w:t>x</w:t></w:r></w:moveTo>`).join("")}</w:p>`],
    ["bookmarks named like those of comments", `<w:p>${Array.from({ length: 6_000 }, (_, i) => `<w:bookmarkStart w:id="${i}" w:name="_MolatComment_${i}_0_${commentKey("")}"/><w:r><w:t>x</w:t></w:r>`).join("")}</w:p>`],
  ])("reads %s in bounded time", async (_name, body) => {
    await timed(body);
  });

  it("reads thousands of comments with stretches of their own in bounded time", async () => {
    const count = 4_000;
    const comments = Array.from({ length: count }, (_, i) => `<w:comment w:id="${i}"/>`).join("");
    const body = `<w:p>${Array.from({ length: count }, (_, i) => `<w:commentRangeStart w:id="${i}"/><w:bookmarkStart w:id="b${i}" w:name="_MolatComment_${i}_0_${commentKey("")}"/><w:r><w:t>x</w:t></w:r><w:bookmarkEnd w:id="b${i}"/><w:r><w:t>y</w:t></w:r><w:commentRangeEnd w:id="${i}"/>`).join("")}</w:p>`;
    const file = reviewDocx(body, comments);
    const { doc: result } = await importDocxWithReview(file);
    expect(result.blocks[0]!.content!.map((inline) => inline.marks?.length ?? 0)).toEqual(Array.from({ length: count * 2 }, (_, i) => 1 - (i % 2)));
    const { ms } = await timeFastestAsync(() => importDocxWithReview(file));
    expect(ms).toBeLessThan(timeBudgetMs());
  });
});
