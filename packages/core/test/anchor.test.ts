import { describe, expect, it } from "vitest";
import { FuzzyAnchorEngine, anchorFromQuote, createTextQuoteAnchor, lineOf, lineStartOffsets } from "../src/comments/anchor.js";

const engine = new FuzzyAnchorEngine();

const DOC = [
  "# Introduction",
  "",
  "The quick brown fox jumps over the lazy dog near the river bank.",
  "",
  "$$",
  "E = mc^2",
  "$$",
  "",
  "The quick brown fox jumps over the lazy dog near the river bank.",
  "",
  "Conclusion paragraph.",
].join("\n");

describe("FuzzyAnchorEngine L1 exact", () => {
  it("resolves prefix+exact+suffix verbatim", () => {
    const anchor = createTextQuoteAnchor(DOC, DOC.indexOf("quick"), DOC.indexOf("lazy dog") + 8);
    const r = engine.resolve(anchor, DOC);
    expect(r.quality).toBe("exact");
    expect(r.orphaned).toBe(false);
    expect(DOC.slice(r.from, r.to)).toBe("quick brown fox jumps over the lazy dog");
    expect(r.startLine).toBe(3);
    expect(r.endLine).toBe(3);
  });

  it("disambiguates a repeated sentence with hintStartLine / hintStartOffset", () => {
    const anchor = anchorFromQuote(DOC, "The quick brown fox jumps", 8)!;
    expect(anchor.hintStartLine).toBe(9);
    const r = engine.resolve({ ...anchor, prefix: "", suffix: "" }, DOC);
    expect(r.startLine).toBe(9);
    const other = engine.resolve({ exact: "The quick brown fox jumps", prefix: "", suffix: "", hintStartLine: 3 }, DOC);
    expect(other.startLine).toBe(3);
    const byOffset = engine.resolve({ exact: "The quick brown fox jumps", prefix: "", suffix: "", hintStartOffset: DOC.lastIndexOf("The quick") }, DOC);
    expect(byOffset.startLine).toBe(9);
  });

  it("anchors whole-document threads at [0, length)", () => {
    const r = engine.resolve(undefined, DOC);
    expect(r).toMatchObject({ quality: "exact", from: 0, to: DOC.length, startLine: 1 });
  });
});

describe("FuzzyAnchorEngine L2 approximate", () => {
  it("re-anchors a quote the AI lightly rewrote (~15% edits)", () => {
    const original = "The quick brown fox jumps over the lazy dog near the river bank.";
    const anchor = createTextQuoteAnchor(DOC, DOC.indexOf(original), DOC.indexOf(original) + original.length);
    const rewritten = DOC.replaceAll("The quick brown fox jumps over the lazy dog near the river bank.", "A quick brown fox jumped over a lazy dog near the river bank.");
    const r = engine.resolve(anchor, rewritten);
    expect(r.quality).toBe("fuzzy");
    expect(r.orphaned).toBe(false);
    expect(r.startLine).toBe(3);
    expect(rewritten.slice(r.from, r.to)).toMatch(/quick brown fox/);
  });

  it("prefers the candidate closest to the hinted line when the quote repeats", () => {
    const anchor = { exact: "The quick brown fox jumps over the lazy dog", prefix: "", suffix: "", hintStartLine: 8 };
    const doc = `${anchor.exact.replace("quick", "slow")}\n\nMiddle\n\n${anchor.exact.replace("jumps", "hops")}\n`;
    const r = engine.resolve(anchor, doc);
    expect(r.startLine).toBe(5);
  });
});

describe("FuzzyAnchorEngine L3 orphan", () => {
  it("never drops a thread: a deleted paragraph is parked at its hinted line", () => {
    const anchor = createTextQuoteAnchor(DOC, DOC.indexOf("Conclusion paragraph"), DOC.indexOf("Conclusion paragraph") + 20);
    const r = engine.resolve(anchor, DOC.replace("Conclusion paragraph.", "Something else entirely."));
    expect(r).toMatchObject({ quality: "none", orphaned: true, startLine: 11, endLine: 11 });
  });
});

describe("helpers", () => {
  it("createTextQuoteAnchor carries ≤48 chars of single-line context and hints", () => {
    const anchor = createTextQuoteAnchor(DOC, DOC.indexOf("lazy dog"), DOC.indexOf("lazy dog") + 8);
    expect(anchor.exact).toBe("lazy dog");
    expect(anchor.prefix.length).toBeLessThanOrEqual(48);
    expect(anchor.prefix).not.toContain("\n");
    expect(anchor.suffix.length).toBeLessThanOrEqual(48);
    expect(anchor.hintStartOffset).toBe(DOC.indexOf("lazy dog"));
    expect(anchor.hintStartLine).toBe(3);
  });

  it("anchorFromQuote returns undefined for a missing quote", () => {
    expect(anchorFromQuote(DOC, "not present")).toBeUndefined();
  });

  it("line helpers are 1-based and handle the document end", () => {
    const starts = lineStartOffsets("a\nb\nc");
    expect(starts).toEqual([0, 2, 4]);
    expect(lineOf(starts, 0)).toBe(1);
    expect(lineOf(starts, 4)).toBe(3);
  });
});
