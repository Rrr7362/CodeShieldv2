import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getFileBytes: vi.fn(),
  getRepoMetadata: vi.fn(),
  getRepositoryTreeForIndexing: vi.fn(),
  getBranchSnapshot: vi.fn(),
  poolQuery: vi.fn(),
  clientQuery: vi.fn(),
  requestRepositoryIndex: vi.fn(),
}));

vi.mock('../../src/services/githubService.js', () => ({
  getFileBytes: mocks.getFileBytes,
  getRepoMetadata: mocks.getRepoMetadata,
  getRepositoryTreeForIndexing: mocks.getRepositoryTreeForIndexing,
  getBranchSnapshot: mocks.getBranchSnapshot,
}));
vi.mock('../../src/config/database.js', () => ({
  pool: { query: mocks.poolQuery },
  withTransaction: (callback) => callback({ query: mocks.clientQuery }),
}));
vi.mock('../../src/services/indexing/indexingJobService.js', () => ({
  requestRepositoryIndex: mocks.requestRepositoryIndex,
}));

import { ingestRepositoryIndex, requestPublicRepositoryIndex } from '../../src/services/indexing/repositoryIngestionService.js';

const repositoryId = '550e8400-e29b-41d4-a716-446655440000';
const requestedBy = '550e8400-e29b-41d4-a716-446655440001';
const indexId = '550e8400-e29b-41d4-a716-446655440002';
const jobId = '550e8400-e29b-41d4-a716-446655440003';

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getRepoMetadata.mockResolvedValue({
    githubRepositoryId: 123,
    owner: 'sample-owner',
    repositoryName: 'sample-repo',
    defaultBranch: 'main',
    isPrivate: false,
  });
  mocks.getBranchSnapshot.mockResolvedValue({ commitSha: 'a'.repeat(40), treeSha: 'b'.repeat(40) });
  mocks.clientQuery.mockResolvedValue({ rows: [{ id: repositoryId }], rowCount: 1 });
  mocks.requestRepositoryIndex.mockResolvedValue({ repositoryId, indexId, jobId, status: 'queued', reused: false });
  mocks.poolQuery.mockResolvedValue({ rows: [], rowCount: 1 });
});

describe('public repository indexing requests', () => {
  it('creates access and pins an immutable commit/tree before queueing', async () => {
    mocks.clientQuery.mockImplementation(async (sql) => {
      if (sql.startsWith('SELECT id FROM repositories')) return { rows: [], rowCount: 0 };
      if (sql.startsWith('INSERT INTO repositories')) return { rows: [{ id: repositoryId }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    });
    const result = await requestPublicRepositoryIndex({
      repositoryUrl: 'https://github.com/sample-owner/sample-repo',
      requestedBy,
    });

    expect(mocks.getBranchSnapshot).toHaveBeenCalledWith('sample-owner', 'sample-repo', 'main');
    expect(mocks.clientQuery.mock.calls.some(([sql]) => sql.includes('pg_advisory_xact_lock'))).toBe(true);
    expect(mocks.clientQuery.mock.calls.at(-1)[1]).toEqual([repositoryId, requestedBy, 'owner']);
    expect(mocks.requestRepositoryIndex).toHaveBeenCalledWith({
      repositoryId,
      requestedBy,
      commitSha: 'a'.repeat(40),
      treeSha: 'b'.repeat(40),
    });
    expect(result.githubUrl).toBe('https://github.com/sample-owner/sample-repo');
  });

  it('rejects private repositories even when the server has a shared GitHub token', async () => {
    mocks.getRepoMetadata.mockResolvedValueOnce({ isPrivate: true });
    await expect(requestPublicRepositoryIndex({
      repositoryUrl: 'https://github.com/sample-owner/private-repo',
      requestedBy,
    })).rejects.toMatchObject({ code: 'PRIVATE_REPOSITORIES_NOT_SUPPORTED', statusCode: 403 });
    expect(mocks.clientQuery).not.toHaveBeenCalled();
  });

  it('rejects non-HTTPS URLs before contacting GitHub', async () => {
    await expect(requestPublicRepositoryIndex({
      repositoryUrl: 'http://github.com/sample-owner/sample-repo',
      requestedBy,
    })).rejects.toMatchObject({ code: 'INVALID_GITHUB_URL', statusCode: 400 });
    expect(mocks.getRepoMetadata).not.toHaveBeenCalled();
  });

  it('rejects encoded path traversal before contacting GitHub', async () => {
    await expect(requestPublicRepositoryIndex({
      repositoryUrl: 'https://github.com/%2e%2e/sample-repo',
      requestedBy,
    })).rejects.toMatchObject({ statusCode: 400 });
    expect(mocks.getRepoMetadata).not.toHaveBeenCalled();
  });
});

describe('repository snapshot ingestion', () => {
  it('stores UTF-8 files, excludes private/generated paths, hashes content, and reports partial skips', async () => {
    mocks.poolQuery.mockResolvedValueOnce({ rows: [{
      github_repository_id: '123',
      github_owner: 'sample-owner',
      repository_name: 'sample-repo',
      commit_sha: 'a'.repeat(40),
      tree_sha: 'b'.repeat(40),
      index_status: 'queued',
      access_role: 'editor',
    }], rowCount: 1 });
    mocks.getRepositoryTreeForIndexing.mockResolvedValue({
      truncated: false,
      recoveredFromTruncation: false,
      tree: [
        { path: 'src/app.js', type: 'blob', mode: '100644', sha: 'blob-js', size: 18 },
        { path: 'README.md', type: 'blob', mode: '100644', sha: 'blob-md', size: 11 },
        { path: 'config/settings.json', type: 'blob', mode: '100644', sha: 'blob-json', size: 3 },
        { path: '.env.production', type: 'blob', mode: '100644', sha: 'blob-env', size: 12 },
        { path: 'node_modules/lib/index.js', type: 'blob', mode: '100644', sha: 'blob-dep', size: 7 },
      ],
    });
    mocks.getFileBytes.mockImplementation(async (_owner, _repo, sha) => ({
      'blob-js': Buffer.from('const app = true;'),
      'blob-md': Buffer.from('# Guide'),
      'blob-json': Buffer.from([0, 1, 2]),
    })[sha]);
    const progress = [];

    const result = await ingestRepositoryIndex({
      jobId, repositoryId, indexId, requestedBy,
      onProgress: async (state) => progress.push(state),
    });

    expect(result).toMatchObject({
      status: 'chunking', totalFiles: 5, eligibleFiles: 3,
      downloadedFiles: 2, skippedFiles: 3, failedFiles: 0,
      partial: true, partialReason: 'file_content_rejected',
    });
    expect(mocks.getFileBytes).toHaveBeenCalledTimes(3);
    const inserts = mocks.poolQuery.mock.calls.filter(([sql]) => sql.includes('INSERT INTO repository_files'));
    expect(inserts).toHaveLength(3);
    expect(inserts[0][1][5]).toMatch(/^[a-f0-9]{64}$/);
    expect(inserts[0][1][8]).toBe('const app = true;');
    expect(progress.at(-1)).toMatchObject({ percent: 90, stage: 'files-downloaded' });
  });

  it('refuses to ingest if the repository became private or changed identity', async () => {
    mocks.poolQuery.mockResolvedValueOnce({ rows: [{
      github_repository_id: '123', github_owner: 'sample-owner', repository_name: 'sample-repo',
      commit_sha: 'a'.repeat(40), tree_sha: 'b'.repeat(40), index_status: 'queued', access_role: 'editor',
    }], rowCount: 1 });
    mocks.getRepoMetadata.mockResolvedValueOnce({ githubRepositoryId: 123, isPrivate: true });

    await expect(ingestRepositoryIndex({ jobId, repositoryId, indexId, requestedBy }))
      .rejects.toMatchObject({ code: 'REPOSITORY_ACCESS_CHANGED', statusCode: 403 });
    expect(mocks.getRepositoryTreeForIndexing).not.toHaveBeenCalled();
  });
});
