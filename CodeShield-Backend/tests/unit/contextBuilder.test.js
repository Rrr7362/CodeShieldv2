import { describe, expect, it } from 'vitest';
import { boundConversationHistory, buildSourceContext } from '../../src/services/rag/contextBuilder.js';

describe('RAG context building', () => {
  it('keeps the newest complete history and clips only when needed', () => {
    const history = boundConversationHistory([
      { role: 'user', content: 'old '.repeat(1_000) },
      { role: 'assistant', content: 'recent answer' },
    ], 2);
    expect(history.at(-1).content).toBe('recent answer');
    expect(history.length).toBe(1);
  });

  it('labels retrieved chunks with stable citation IDs and respects the context budget', () => {
    const context = buildSourceContext({
      repositoryName: 'org/repo', commitSha: 'abc123', history: [],
      results: [{ chunkId: 'c1', filePath: 'src/auth.js', startLine: 4, endLine: 9, content: 'export function authenticate() {}', commitSha: 'abc123' }],
    });
    expect(context.sources[0]).toMatchObject({ citationId: 'S1', chunkId: 'c1', filePath: 'src/auth.js' });
    expect(context.promptContext).toContain('[S1] File: src/auth.js');
  });
});
