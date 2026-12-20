import { describe, expect, it } from 'vitest';
import { toTrustedCitation, validateCitationReferences } from '../../src/services/rag/citationService.js';

describe('RAG citations', () => {
  it('keeps only source labels supplied to the model and removes invented labels', () => {
    const source = { citationId: 'S1', chunkId: 'chunk-1', filePath: 'src/auth.js', startLine: 4, endLine: 9 };
    expect(validateCitationReferences('Auth is checked [S1]. Secret is here [S9].', [source])).toEqual({
      answer: 'Auth is checked [S1]. Secret is here .', citations: [source],
    });
  });

  it('builds source links from the trusted GitHub origin and pinned commit', () => {
    const citation = toTrustedCitation({
      citationId: 'S1', chunkId: 'chunk-1', filePath: 'src/auth module.js', startLine: 4, endLine: 9,
      commitSha: 'a'.repeat(40),
    }, 'https://github.com/example/repo');
    expect(citation.githubUrl).toBe(`https://github.com/example/repo/blob/${'a'.repeat(40)}/src/auth%20module.js#L4-L9`);
    expect(toTrustedCitation({ citationId: 'S1', chunkId: 'x', filePath: 'x.js', startLine: 1, endLine: 1, commitSha: 'bad' }, 'https://evil.example/repo').githubUrl).toBeNull();
  });
});
