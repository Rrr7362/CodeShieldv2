import { describe, expect, it } from 'vitest';
import {
  reciprocalRankFusion,
  reduceOverlappingChunks,
  selectDiverseResults,
} from '../../src/services/rag/reciprocalRankFusion.js';

const item = (chunkId, extra = {}) => ({ chunkId, filePath: 'src/a.js', startLine: 1, endLine: 10, ...extra });

describe('reciprocalRankFusion', () => {
  it('uses one-based ranks, combines duplicate chunks, and keeps source ranks', () => {
    const results = reciprocalRankFusion({
      semantic: [item('a'), item('b')],
      keyword: [item('b'), item('c')],
    }, { k: 60 });
    expect(results[0].chunkId).toBe('b');
    expect(results[0].rrfScore).toBeCloseTo((1 / 62) + (1 / 61));
    expect(results[0]).toMatchObject({ semanticRank: 2, keywordRank: 1 });
  });

  it('supports weights, empty lists, stable ties, and missing result IDs', () => {
    expect(reciprocalRankFusion({ semantic: [], keyword: [] })).toEqual([]);
    const results = reciprocalRankFusion({ semantic: [item('b'), {}, item('a')] }, { k: 60, weights: { semantic: 2 } });
    expect(results.map((result) => result.chunkId)).toEqual(['b', 'a']);
    expect(results[0].rrfScore).toBeCloseTo(2 / 61);
  });

  it('reduces highly overlapping ranges and limits repeated file context', () => {
    const overlapping = [
      item('best', { rrfScore: 1, startLine: 1, endLine: 20 }),
      item('duplicate', { rrfScore: 0.8, startLine: 5, endLine: 22 }),
      item('other-file', { filePath: 'src/b.js', rrfScore: 0.5 }),
    ];
    expect(reduceOverlappingChunks(overlapping).map((result) => result.chunkId)).toEqual(['best', 'other-file']);
    const diverse = selectDiverseResults([
      item('a', { filePath: 'src/a.js' }), item('b', { filePath: 'src/a.js' }),
      item('c', { filePath: 'src/a.js' }), item('d', { filePath: 'src/b.js' }),
    ], { limit: 3, maxPerFile: 1 });
    expect(diverse.map((result) => result.chunkId)).toEqual(['a', 'd', 'b']);
  });
});
