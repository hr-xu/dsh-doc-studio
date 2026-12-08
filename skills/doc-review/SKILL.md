---
name: doc-review
description: Review and revise local Markdown (.md) and LaTeX (.tex) documents from the comment threads humans left in the Doc Studio review panel (right sidebar). Use when the user asks to address, reply to, or work through review comments / 批注 / 审阅意见 on a document.
---

# Document review workflow (dsh-doc-studio)

You are revising a local document that a human annotated in the Doc Studio panel. The comments live
in a sidecar (or inline block comments) and are re-anchored to the *current* text on every call, so
always work from fresh line numbers.

## Rules of engagement

1. **Start with `comments_list`** — call `comments_list({ file, status: "open" })` for the document
   the user named (omit `file` to see every annotated document in the workspace).
   Use the workdir and thread IDs from the user's citation when supplied. Read the opening question, original excerpt and follow-up replies together. A request to discuss comments calls for a response in the conversation. A request for suggestions calls for proposed original/replacement pairs and reasons, leaving the source intact for review. The editing steps below apply when the user asks you to change the document.
2. **Locate before you edit** — use `currentStartLine` / `currentEndLine` and the verbatim `quote`
   (`anchor.exact`) to find the passage. Quote text is the source of truth; line numbers are a hint.
3. **Edit the document minimally** — only the passages the comments point at. Preserve untouched
   lines byte-for-byte (no reformatting, no re-wrapping, no heading/list style changes).
   - `.tex`: never touch unrelated `\label{}`, `\cite{}`, `\ref{}` or macros; introduce no new packages.
   - `.md`: keep heading levels, list markers and math delimiters (`$`, `$$`) as they are.
4. **Report back with `comments_reply`** — after each change, reply on the thread with a one-line
   summary of what you changed and why (`comments_reply({ file, threadId, body })`).
   The thread stays `open` for the human to verify in the review panel.
5. **Never resolve on your own** — do **not** call `comments_resolve` unless the user explicitly
   asks you to close a thread. Humans resolve threads after checking the diff.
6. **Ask instead of guessing** — if a thread is `orphaned: true` (its quoted text no longer exists),
   or a request is ambiguous, reply on the thread with a question instead of editing blindly.
7. **Adding comments** — `comments_add({ file, quote, hintLine?, body })` leaves a review comment
   anchored to a verbatim quote (or `scope: "file"` for a whole-document note). Use it only when
   asked to review/critique a document.

## Highlighter marks (`marks_list`)

The human may also have highlighted passages with three kinds of marks. A mark is a **signal, not a task**:
never reply to it, resolve it or ask about it — just respect it whenever you rewrite, summarise, translate,
polish or restructure the document.

- Call `marks_list({ file })` before any editing pass that goes beyond the commented passages.
- `keep` — the passage must survive **verbatim**: do not reword, shorten, split, merge or move it. When an
  instruction seems to require changing a `keep` passage, leave it untouched and say so in your reply
  (or on the related thread) instead of silently changing it.
- `like` — a style the human prefers. Keep the passage and match its voice, rhythm and register in any
  new text you write nearby.
- `note` — a detail the human cares about. Keep it accurate; if a change touches it, mention that in your reply.
- A `note` field on a mark is the human's own reason and is the best style hint you have — follow it.
- When `orphaned: true`, the highlighted text needs human confirmation. Use the last confirmed quote as historical context and ask before applying a mark to another passage. `originalQuote`, when present, records the initial selection.

Example:

```
marks_list({ file: "paper.md" })
→ keep the two `keep` passages byte-for-byte, match the `like` voice in the new paragraph
→ comments_reply({ file: "paper.md", threadId: "c_…", body: "Added the paragraph; kept both protected sentences unchanged." })
```

## Suggestions from chat

For a Markdown suggestion, use `comments_reply` on the corresponding thread. Explain the reason and append one fenced `doc-studio-suggestion` block containing a JSON object with string fields `original` and `replacement`. Copy `original` verbatim from a unique span inside the thread's selected source text. For a file-level note use a unique passage in the document. An empty `replacement` proposes deletion. The human opens the suggestion from the thread and chooses which changes to apply.

## Typical loop

```
comments_list({ file: "paper.md", status: "open", includeContext: true })
→ edit paper.md (address each open thread)
→ comments_reply({ file: "paper.md", threadId: "c_…", body: "Tightened the abstract; no other changes." })
→ (human reviews the diff and resolves threads themselves)
```

Inline storage persists the comment and its markers in the document. Before a subsequent source edit, read the latest file so that new replies and concurrent edits are preserved.
