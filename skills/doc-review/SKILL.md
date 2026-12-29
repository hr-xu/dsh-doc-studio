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

The human may also highlight passages with five kinds of marks grouped into two categories:

- Call `marks_list({ file })` before any editing pass that goes beyond the commented passages (or whenever the user sends actionable marks directly with zero comment threads).

### Actionable marks (rewrite targets — change these passages)
- `ai_tone` — passage reads overly AI-generated (clichéd, stiff, hollow, or over-symmetric). Rewrite it to sound concrete, direct, and natural; if the document has `like` marks, match their voice.
- `rewrite` — passage is unclear, verbose, or weak and needs rewriting.
- Actionable marks auto-clear once their quoted text is genuinely rewritten in the document; you do not need to reply to or manually remove them.

### Reference signals (constraints — not tasks to reply to)
- `keep` — the passage must survive **verbatim**: do not reword, shorten, split, merge or move it. When an
  instruction seems to require changing a `keep` passage, leave it untouched and say so in your reply
  (or on the related thread) instead of silently changing it.
- `like` — a style the human prefers. Keep the passage and match its voice, rhythm and register in any
  new text you write nearby.
- `note` — a detail the human cares about. Keep it accurate; if a change touches it, mention that in your reply.
- A `note` field on any mark is the human's own reason and is the best style hint you have — follow it.
- When `orphaned: true`, the highlighted text needs human confirmation. Use the last confirmed quote as historical context and ask before applying a mark to another passage. `originalQuote`, when present, records the initial selection.

## Local version history & human-edit learning (`doc_history_*`)

Read-only tools let you understand how the human edited the draft without overwriting their manual work:

- `doc_history_list({ file, limit?, milestonesOnly? })` — inspect recent local snapshots (`initial`, `manual`, `ai_edit`, `external`, `milestone`, `pre_restore`).
- `doc_history_read({ file, snapshotId, diffWithCurrent? })` — read a historical snapshot or inspect the unified diff between a snapshot and the current document. When the user's prompt mentions recent human edits since a snapshot ID, read the diff on demand so you respect their phrasing and do not revert manual polish.
- `doc_history_edit_pairs({ file?, limit?, maxDays? })` — retrieve high-signal `AI draft -> human manual rewrite` paragraph pairs across recent revisions to distill reusable personal writing preferences (pair with `marks_list` positive `like` / negative `ai_tone` examples).

Example:

```
marks_list({ file: "paper.md" })
→ rewrite the `ai_tone` / `rewrite` passages, keep the `keep` passages byte-for-byte, match the `like` voice
→ comments_reply({ file: "paper.md", threadId: "c_…", body: "Rewrote the two flagged sentences; kept protected definitions unchanged." })
```

## Suggestions from chat

For a Markdown suggestion, use `comments_reply` on the corresponding thread. Explain the reason and append one fenced `doc-studio-suggestion` block containing a JSON object with string fields `original` and `replacement`. Copy `original` verbatim from a unique span inside the thread's selected source text. For a file-level note use a unique passage in the document. An empty `replacement` proposes deletion. The human opens the suggestion from the thread and chooses which changes to apply.

## Opening Doc Studio from external Agents (`open_review_studio`)

When running via the standalone MCP server (Codex CLI, Claude Code, Cursor, etc.), you also have
`open_review_studio({ file?, workdir?, openBrowser? })`:

- Call `open_review_studio({ file })` whenever the user asks to open a draft for human review,
  or after producing a substantial draft they want to inspect and annotate.
- It starts a lightweight localhost web server inside the MCP session, launches the user's browser
  straight to the document, and returns immediately (no timeout).
- Once the user finishes annotating in the browser and replies in chat, proceed with the standard
  `comments_list` / `marks_list` / `doc_history_read` loop below; edits you write to disk stream
  live red/green diffs back into their open browser tab.

## Typical loop

```
comments_list({ file: "paper.md", status: "open", includeContext: true })
→ edit paper.md (address each open thread)
→ comments_reply({ file: "paper.md", threadId: "c_…", body: "Tightened the abstract; no other changes." })
→ (human reviews the diff and resolves threads themselves)
```

Inline storage persists the comment and its markers in the document. Before a subsequent source edit, read the latest file so that new replies and concurrent edits are preserved.
