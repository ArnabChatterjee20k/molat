---
id: 12
title: Conversion: DOCX import/export (first), then PDF, ODT, EPUB
status: in-progress
owner: agent-convert
branch: feat/convert-docx
---

## Goal
packages/convert: DOCX ↔ Molat Doc, written by us, running in Node and workers.

## Scope (this issue: DOCX only)
- Export: paragraphs, headings (Heading1-6 styles), bold/italic/underline/strike/code/sub/sup/highlight/link, bullet/ordered/task lists with nesting (numbering.xml), blockquote, code block, horizontal rule, images (embedded media), hard breaks. Zip via a small dependency (justify, e.g. fflate).
- Import: the same set, plus styles mapped by outline level, lists from numPr, hyperlinks from rels, images → data placeholder callback `uploadImage(bytes, mime) → src`.
- Use the default schema names from issue 2 (paragraph, heading, bullet_list, list_item, …).

## Done when
Round trip doc → docx → doc equal for the supported set; the produced .docx opens in LibreOffice headless conversion if available locally (attach real output), golden XML snapshots. Follow-ups (PDF, ODT, EPUB, comments, tracked changes) filed as board issues.
