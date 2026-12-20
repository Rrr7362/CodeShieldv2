import { describe, expect, it, vi } from 'vitest';
import { expandRepositoryTree } from '../../src/services/githubService.js';

describe('GitHub tree expansion', () => {
  it('uses a complete recursive tree without extra API calls', async () => {
    const fetchTree = vi.fn().mockResolvedValue({ data: {
      truncated: false,
      tree: [{ path: 'src/index.js', type: 'blob', sha: 'blob-1' }],
    } });
    const result = await expandRepositoryTree(fetchTree, 'root-sha');

    expect(result).toMatchObject({ truncated: false, recoveredFromTruncation: false });
    expect(result.tree[0].path).toBe('src/index.js');
    expect(fetchTree).toHaveBeenCalledTimes(1);
  });

  it('recovers a GitHub-truncated tree by walking immutable subtrees', async () => {
    const fetchTree = vi.fn(async (sha, recursive) => {
      if (recursive) return { data: { truncated: true, tree: [] } };
      if (sha === 'root-sha') return { data: { truncated: false, tree: [
        { path: 'src', type: 'tree', sha: 'src-sha' },
        { path: 'README.md', type: 'blob', sha: 'readme-sha' },
      ] } };
      return { data: { truncated: false, tree: [
        { path: 'index.js', type: 'blob', sha: 'index-sha' },
      ] } };
    });
    const result = await expandRepositoryTree(fetchTree, 'root-sha');

    expect(result).toMatchObject({ truncated: false, recoveredFromTruncation: true });
    expect(result.tree.map(({ path }) => path)).toEqual(['src/index.js', 'README.md']);
  });

  it('returns an explicit partial-tree flag when its configured cap is reached', async () => {
    const fetchTree = vi.fn(async (_sha, recursive) => recursive
      ? { data: { truncated: true, tree: [] } }
      : { data: { truncated: false, tree: [
        { path: 'a.js', type: 'blob', sha: 'a' },
        { path: 'b.js', type: 'blob', sha: 'b' },
      ] } });
    const result = await expandRepositoryTree(fetchTree, 'root-sha', { maxNodes: 1 });

    expect(result.truncated).toBe(true);
    expect(result.tree).toHaveLength(1);
  });
});
