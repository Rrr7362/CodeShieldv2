import { describe, expect, it, vi } from 'vitest';
import { hybridSearch } from '../../src/services/rag/hybridSearchService.js';

const repositoryId = '11111111-1111-4111-8111-111111111111';
const semanticResults = [
  { chunkId: 'shared', filePath: 'src/a.js', startLine: 1, endLine: 10, similarity: 0.8, content: 'A' },
  { chunkId: 'semantic', filePath: 'src/b.js', startLine: 1, endLine: 10, content: 'B' },
];
const keywordResults = [
  { chunkId: 'shared', filePath: 'src/a.js', startLine: 1, endLine: 10, keywordScore: 3, content: 'A' },
  { chunkId: 'keyword', filePath: 'src/c.js', startLine: 1, endLine: 10, content: 'C' },
];
const common = {
  authorizationScope: { ownerId: 'user' },
  repositoryResolver: async () => ({ active_index_id: 'index-id' }),
  indexResolver: async () => ({ id: 'index-id', commit_sha: 'sha', embedding_model: 'gemini-embedding-2', embedding_dimensions: 768, embedding_input_version: 'code-retrieval-v1' }),
  cacheClient: () => ({ get: async () => null, set: async () => 'OK' }),
};

describe('hybridSearch', () => {
  it('runs semantic and keyword retrieval concurrently and fuses their candidates', async () => {
    const calls = [];
    const semanticRetriever = vi.fn(async () => {
      calls.push('semantic');
      return { indexId: 'index-id', commitSha: 'sha', results: semanticResults };
    });
    const keywordRetriever = vi.fn(async () => {
      calls.push('keyword');
      return { indexId: 'index-id', commitSha: 'sha', results: keywordResults };
    });
    const result = await hybridSearch({
      repositoryId, query: 'token validation', authorizationScope: { ownerId: 'user' },
      semanticRetriever, keywordRetriever, ...common,
    });
    expect(calls).toEqual(['semantic', 'keyword']);
    expect(semanticRetriever).toHaveBeenCalledWith(expect.objectContaining({ limit: 20 }));
    expect(keywordRetriever).toHaveBeenCalledWith(expect.objectContaining({ limit: 20 }));
    expect(result.mode).toBe('hybrid');
    expect(result.results[0]).toMatchObject({ chunkId: 'shared', semanticRank: 1, keywordRank: 1 });
    expect(result.candidateCounts).toEqual({ semantic: 2, keyword: 2 });
  });

  it('supports semantic and keyword-only modes and rejects unknown modes', async () => {
    const semanticRetriever = vi.fn(async () => ({ indexId: 'i', commitSha: 's', results: semanticResults }));
    const keywordRetriever = vi.fn(async () => ({ indexId: 'i', commitSha: 's', results: keywordResults }));
    const semantic = await hybridSearch({ repositoryId, query: 'q', mode: 'semantic', semanticRetriever, keywordRetriever, ...common });
    expect(semantic.mode).toBe('semantic');
    expect(keywordRetriever).not.toHaveBeenCalled();
    const keyword = await hybridSearch({ repositoryId, query: 'q', mode: 'keyword', semanticRetriever, keywordRetriever, ...common });
    expect(keyword.mode).toBe('keyword');
    expect(semanticRetriever).toHaveBeenCalledOnce();
    await expect(hybridSearch({ repositoryId, query: 'q', mode: 'invalid' })).rejects.toMatchObject({ code: 'INVALID_SEARCH_MODE' });
  });
});
