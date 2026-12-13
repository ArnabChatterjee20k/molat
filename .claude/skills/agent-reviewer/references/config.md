# Review config (optional)

Read from the **base** ref, first match wins: `.agent-review.json`, `appwrite.review.json`, `.hansi.json`
(the last two are Hansi's own names, so a repo already set up for Hansi works as is). Every field is
optional, and unknown keys are ignored.

```jsonc
{
  "reviews": {
    "profile": "balanced",        // chill | balanced | strict
    "minSeverity": "minor",       // findings below this are not reported
    "maxComments": 15,            // the most findings to report, most severe first
    "requestChanges": "major",    // lowest severity that means "request changes"; or "never"
    "approve": true,              // false: never say approve, only comment
    "pathFilters": ["!docs/**"],  // globs of files to review; a leading ! excludes
    "generated": ["src/sdk/**"]   // regenerate and compare these instead of reading them line by line
  },
  "instructions": "Free-text review instructions for this repo.",
  "pathInstructions": [
    { "path": "migrations/**", "instructions": "Every migration needs a down step." }
  ],
  "language": "en"
}
```

`instructions` and the `pathInstructions` that match changed files are trusted rules, just like the
guideline files.
