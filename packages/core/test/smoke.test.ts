import { describe, expect, it } from "vitest";

import search from "approx-string-match";
import { diff3Merge } from "node-diff3";
import { z } from "zod";
import { createParser } from "eventsource-parser";

import { CORE_VERSION, PLUGIN_NAME } from "../src/index.js";

describe("core smoke: runtime dependencies load and run", () => {
  it("exports base constants", () => {
    expect(CORE_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
    expect(PLUGIN_NAME).toBe("dsh-doc-studio");
  });

  it("approx-string-match finds approximate matches (search(text, pattern, maxErrors))", () => {
    const text = "Four score and seven";
    expect(search(text, "annd", 2)).toEqual([{ start: 11, end: 14, errors: 1 }]);
    expect(search(text, "does-not-exist", 0)).toEqual([]);
  });

  it("node-diff3 merges clean and conflicting changes (diff3Merge(a, base, b))", () => {
    const lines = (s: string) => s.split("\n");
    // Non-adjacent edits on each side merge cleanly.
    const clean = diff3Merge(lines("a\nB\nc\nd"), lines("a\nb\nc\nd"), lines("a\nb\nc\nD"));
    expect(clean.some((h) => h.conflict)).toBe(false);
    // The same line edited differently on both sides conflicts.
    const conflict = diff3Merge(lines("a\nX\nc\nd"), lines("a\nb\nc\nd"), lines("a\nY\nc\nd"));
    expect(conflict.some((h) => h.conflict)).toBe(true);
    // Note: adjacent (touching) edits on each side are reported as a conflict too.
    const adjacent = diff3Merge(lines("a\nB\nc\nd"), lines("a\nb\nc\nd"), lines("a\nb\nC\nd"));
    expect(adjacent.some((h) => h.conflict)).toBe(true);
  });

  it("zod validates a flat object schema", () => {
    const Schema = z.object({ file: z.string().min(1), hintLine: z.number().int().optional() });
    expect(Schema.safeParse({ file: "README.md" }).success).toBe(true);
    expect(Schema.safeParse({ file: "" }).success).toBe(false);
  });

  it("eventsource-parser parses an SSE stream (createParser({ onEvent }))", () => {
    const events: { event?: string; data: string }[] = [];
    const parser = createParser({ onEvent: (ev) => events.push({ event: ev.event, data: ev.data }) });
    parser.feed("event: token\ndata: hel");
    parser.feed("lo\n\n");
    expect(events).toEqual([{ event: "token", data: "hello" }]);
  });
});
