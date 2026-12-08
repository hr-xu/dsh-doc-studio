import { describe, expect, it } from 'vitest';
import { sourceRangeForSelection } from '../src/components/ReadOnlyView.js';
import { readSuggestion, proposedDocument } from '../src/thread-suggestion.js';
import type { CommentThread } from '../src/types.js';

const report = '| 1 | **75%** |\n| 2 | **75%** |';
const start = report.lastIndexOf('75%');
const thread: CommentThread = { id: 't', file: 'report.md', scope: 'selection', status: 'open', updatedAt: '', messages: [], resolvedRange: { from: start, to: start + 3, startLine: 2, endLine: 2 } };

describe('anchored discussion and review', () => {
  it('uses range positions when both cells contain the same text', () => {
    const nodes = [{ data: '75%' }, { data: '75%' }] as Text[];
    const points = nodes.flatMap((node, i) => [0, 1, 2].map(offset => ({ node, offset, raw: (i ? start : report.indexOf('75%')) + offset })));
    const range = { comparePoint: (node: Text) => node === nodes[1] ? 0 : -1, toString: () => '75%' } as unknown as Range;
    expect(sourceRangeForSelection(points, range)).toEqual({ from: start, to: start + 3 });
  });
  it('opens an AI reply as a candidate in the correct cell, retaining Markdown', () => {
    const result = readSuggestion('核对分母后修正。\n```doc-studio-suggestion\n{"original":"75%","replacement":"57%"}\n```');
    expect(result?.text).toBe('核对分母后修正。');
    expect(proposedDocument(report, thread, result!.edit)).toBe('| 1 | **75%** |\n| 2 | **57%** |');
    expect(proposedDocument(report, { ...thread, orphaned: true }, result!.edit)).toBeNull();
    expect(proposedDocument(report, { ...thread, scope: 'file' }, result!.edit)).toBeNull();
    expect(readSuggestion('Just prose')).toBeNull();
  });
});
