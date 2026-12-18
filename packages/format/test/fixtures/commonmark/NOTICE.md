# Spec examples

Test data, not code: the examples of two specifications, each as its Markdown input and the HTML
the specification gives for it, with the example number, section and line numbers. They were
extracted from the specification texts; no parser's code or test runner was used.

- `commonmark-0.31.2.json`: all 652 examples of the CommonMark Spec, version 0.31.2
  (`spec.txt` at https://github.com/commonmark/commonmark-spec, tag 0.31.2).
  Copyright John MacFarlane. Licensed under the Creative Commons Attribution-ShareAlike 4.0
  International licence (CC BY-SA 4.0, https://creativecommons.org/licenses/by-sa/4.0/).
- `gfm-0.29-extensions.json`: the 23 examples of the GitHub Flavored Markdown Spec, version 0.29-gfm,
  in its extension sections: tables, task list items, strikethrough and autolinks
  (`test/spec.txt` at https://github.com/github/cmark-gfm). Copyright GitHub, Inc. and
  John MacFarlane. Licensed under CC BY-SA 4.0 like the CommonMark Spec it extends. The spec
  marks its task list examples `disabled`; markdown-reader.test.ts runs them all the same.

Both files are the examples as published, unchanged except for the JSON encoding. They are used
only by `packages/format/test/markdown-reader.test.ts`.
