import { describe, expect, it, vi } from 'vitest';
import {
  findAccessibleCitation,
  findAccessibleRepository,
  findAccessibleIndexingJob,
} from '../../src/repositories/repositoryStore.js';

const repositoryId = '550e8400-e29b-41d4-a716-446655440000';
const ownerId = '550e8400-e29b-41d4-a716-446655440001';

describe('repository access queries', () => {
  it('binds both repository and session owner IDs as SQL parameters', async () => {
    const row = { id: repositoryId, access_role: 'viewer' };
    const queryable = { query: vi.fn().mockResolvedValue({ rows: [row] }) };

    await expect(findAccessibleRepository(repositoryId, ownerId, queryable)).resolves.toEqual(row);
    expect(queryable.query).toHaveBeenCalledWith(
      expect.stringContaining('a.owner_id = $2'),
      [repositoryId, ownerId],
    );
  });

  it('scopes citations through the owning chat session and repository access', async () => {
    const queryable = { query: vi.fn().mockResolvedValue({ rows: [] }) };

    await expect(findAccessibleCitation(repositoryId, ownerId, queryable)).resolves.toBeNull();
    const [sql, parameters] = queryable.query.mock.calls[0];
    expect(sql).toContain('JOIN chat_sessions');
    expect(sql).toContain('JOIN repository_access');
    expect(sql).toContain('a.owner_id = $2');
    expect(parameters).toEqual([repositoryId, ownerId]);
  });

  it('scopes indexing jobs to a current repository member', async () => {
    const queryable = { query: vi.fn().mockResolvedValue({ rows: [] }) };

    await findAccessibleIndexingJob(repositoryId, ownerId, queryable);
    expect(queryable.query.mock.calls[0][1]).toEqual([repositoryId, ownerId]);
    expect(queryable.query.mock.calls[0][0]).toContain('repository_access');
  });
});
