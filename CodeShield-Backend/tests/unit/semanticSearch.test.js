import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  connect: vi.fn(),
  findAccessibleRepository: vi.fn(),
  generateQueryEmbedding: vi.fn(),
}));

vi.mock('../../src/config/database.js', () => ({ pool: { query: mocks.query, connect: mocks.connect } }));
vi.mock('../../src/repositories/repositoryStore.js', () => ({ findAccessibleRepository: mocks.findAccessibleRepository }));
vi.mock('../../src/services/rag/embeddingService.js', () => ({ generateQueryEmbedding: mocks.generateQueryEmbedding }));

const { semanticSearch } = await import('../../src/services/rag/semanticSearchService.js');
const REPOSITORY_ID = '11111111-1111-4111-8111-111111111111';
const INDEX_ID = '22222222-2222-4222-8222-222222222222';

describe('semanticSearch', () => {
  let client;
  beforeEach(() => {
    vi.clearAllMocks();
    client = { query: vi.fn(), release: vi.fn() };
    mocks.connect.mockResolvedValue(client);
    mocks.findAccessibleRepository.mockResolvedValue({ id: REPOSITORY_ID, active_index_id: INDEX_ID });
    mocks.query.mockResolvedValue({ rowCount: 1, rows: [{
      id: INDEX_ID, repository_id: REPOSITORY_ID, commit_sha: 'commit-sha',
      embedding_model: 'gemini-embedding-2', embedding_dimensions: 768,
      embedding_input_version: 'code-retrieval-v1',
    }] });
    mocks.generateQueryEmbedding.mockResolvedValue([0.5, ...Array(767).fill(0.01)]);
    client.query.mockImplementation(async (sql) => {
      if (String(sql).includes('SELECT chunk.id AS chunk_id')) return { rows: [{
        chunk_id: 'chunk-id', file_path: 'src/auth.js', language: 'JavaScript',
        symbol_name: 'verifyToken', class_name: 'AuthService', chunk_type: 'function',
        start_line: 10, end_line: 20, similarity: 0.82, content: 'function verifyToken() {}', commit_sha: 'commit-sha',
      }] };
      return { rows: [] };
    });
  });

  it('authorizes the repository, resolves its ready index, embeds the query, and returns trusted source metadata', async () => {
    const result = await semanticSearch({
      repositoryId: REPOSITORY_ID, query: 'where is token verification?', limit: 5,
      authorizationScope: { ownerId: 'owner-id' },
    });
    expect(mocks.findAccessibleRepository).toHaveBeenCalledWith(REPOSITORY_ID, 'owner-id');
    expect(mocks.generateQueryEmbedding).toHaveBeenCalledWith('where is token verification?', {
      model: 'gemini-embedding-2', dimensions: 768,
    });
    expect(client.query).toHaveBeenCalledWith('SET LOCAL enable_indexscan = off');
    expect(result.results[0]).toMatchObject({
      chunkId: 'chunk-id', filePath: 'src/auth.js', symbolName: 'verifyToken',
      startLine: 10, endLine: 20, similarity: 0.82, commitSha: 'commit-sha',
    });
    expect(result.mode).toBe('semantic');
    expect(client.release).toHaveBeenCalledOnce();
  });

  it('uses an explicit same-repository index and enforces the similarity threshold', async () => {
    client.query.mockImplementation(async (sql) => String(sql).includes('SELECT chunk.id AS chunk_id')
      ? { rows: [{ chunk_id: 'low', similarity: 0.01 }] }
      : { rows: [] });
    const result = await semanticSearch({
      repositoryId: REPOSITORY_ID, indexId: INDEX_ID, query: 'token',
      authorizationScope: { ownerId: 'owner-id' },
    });
    expect(mocks.query.mock.calls[0][1]).toEqual([REPOSITORY_ID, 'owner-id', INDEX_ID]);
    expect(result.candidateCount).toBe(1);
    expect(result.results).toEqual([]);
  });

  it('rejects empty queries and missing authorization before provider or vector search calls', async () => {
    await expect(semanticSearch({ repositoryId: REPOSITORY_ID, query: ' ', authorizationScope: { ownerId: 'owner-id' } }))
      .rejects.toMatchObject({ code: 'INVALID_SEARCH_QUERY' });
    await expect(semanticSearch({ repositoryId: REPOSITORY_ID, query: 'token' }))
      .rejects.toMatchObject({ code: 'SESSION_REQUIRED' });
    expect(mocks.generateQueryEmbedding).not.toHaveBeenCalled();
  });
});
