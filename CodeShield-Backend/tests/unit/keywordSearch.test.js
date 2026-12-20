import { describe, expect, it } from 'vitest';
import { buildKeywordTsQuery, normalizeIdentifierQuery } from '../../src/services/rag/keywordSearchService.js';

describe('keyword search query preparation', () => {
  it('splits camelCase, acronyms, snake_case, and paths while preserving exact values for SQL matching', () => {
    expect(normalizeIdentifierQuery('getRepoMetadata')).toBe('get Repo Metadata');
    expect(normalizeIdentifierQuery('HTTPServer/get_repo-data')).toBe('HTTP Server get repo data');
  });

  it('builds a safe OR query from meaningful natural-language and identifier terms', () => {
    expect(buildKeywordTsQuery('Where does token optimization happen?')).toBe('token | optimization | happen');
    expect(buildKeywordTsQuery('repository_index_id')).toBe('repository | index | id');
    expect(buildKeywordTsQuery('the and or')).toBe('');
  });
});
