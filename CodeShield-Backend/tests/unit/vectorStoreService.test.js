import { describe, expect, it, vi } from 'vitest';
import { fromSql } from 'pgvector';
import { storeEmbedding } from '../../src/services/rag/vectorStoreService.js';

describe('vectorStoreService', () => {
  it('serializes vectors with pgvector and scopes the write to repository access and model settings', async () => {
    const client = { query: vi.fn().mockResolvedValue({ rowCount: 1, rows: [{ id: 'chunk-id' }] }) };
    const embedding = [0.5, ...Array(767).fill(0.01)];
    const result = await storeEmbedding({
      chunkId: 'chunk-id', indexId: 'index-id', repositoryId: 'repo-id', requestedBy: 'user-id',
      embedding, client,
    });
    expect(result).toBe('chunk-id');
    const [sql, params] = client.query.mock.calls[0];
    expect(fromSql(params[0])).toEqual(embedding);
    expect(sql).toContain('target_index.embedding_model = $6');
    expect(sql).toContain('target_index.embedding_input_version = $8');
    expect(sql).toContain("access.access_role IN ('owner', 'editor')");
  });

  it('does not send invalid dimensions to PostgreSQL', async () => {
    const client = { query: vi.fn() };
    await expect(storeEmbedding({
      chunkId: 'chunk-id', indexId: 'index-id', repositoryId: 'repo-id', requestedBy: 'user-id',
      embedding: [1, 2], dimensions: 768, client,
    })).rejects.toThrow(/invalid shape or value/i);
    expect(client.query).not.toHaveBeenCalled();
  });
});
