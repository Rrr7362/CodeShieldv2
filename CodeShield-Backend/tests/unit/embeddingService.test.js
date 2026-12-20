import { describe, expect, it, vi } from 'vitest';
import {
  buildDocumentEmbeddingInput,
  buildQueryEmbeddingInput,
  generateBatchEmbeddings,
  generateDocumentEmbedding,
  generateQueryEmbedding,
  validateEmbedding,
} from '../../src/services/rag/embeddingService.js';

const validVector = (value = 0.25, dimensions = 768) => [value, ...Array(dimensions - 1).fill(0.01)];
const makeClient = (embedContent) => ({ models: { embedContent } });
const cacheClient = () => ({ get: async () => null, set: async () => 'OK' });

describe('Gemini code embeddings', () => {
  it('formats document input with file, language, class, symbol, and code context', () => {
    const result = buildDocumentEmbeddingInput({
      filePath: 'src/auth.ts', language: 'TypeScript', className: 'AuthService',
      symbolName: 'verifyToken', content: 'return token.isValid();',
    });
    expect(result.title).toBe('src/auth.ts | TypeScript | class AuthService | symbol verifyToken');
    expect(result.text).toContain('text: return token.isValid();');
    expect(buildQueryEmbeddingInput('How is a token verified?')).toBe('task: code retrieval | query: How is a token verified?');
  });

  it('validates finite, nonzero vectors with the configured dimensions', () => {
    expect(validateEmbedding(validVector())).toHaveLength(768);
    expect(() => validateEmbedding([0, 1], 768)).toThrow(/invalid shape or value/i);
    expect(() => validateEmbedding([NaN, ...Array(767).fill(1)], 768)).toThrow(/invalid shape or value/i);
    expect(() => validateEmbedding(Array(768).fill(0), 768)).toThrow(/zero vector/i);
  });

  it('uses the Gemini Embedding 2 prompt format and SDK timeout/dimension settings', async () => {
    const embedContent = vi.fn().mockResolvedValue({
      embeddings: [{ values: validVector() }],
      usageMetadata: { promptTokenCount: 42 },
    });
    const response = await generateDocumentEmbedding({
      content: 'export function getUser() {}', filePath: 'src/user.js', language: 'JavaScript', symbolName: 'getUser',
    }, { client: makeClient(embedContent), timeoutMs: 2_000, maxRetries: 0 });
    expect(embedContent).toHaveBeenCalledOnce();
    const request = embedContent.mock.calls[0][0];
    expect(request.model).toBe('gemini-embedding-2');
    expect(request.config).toMatchObject({ outputDimensionality: 768, httpOptions: { timeout: 2_000 } });
    expect(request.config.taskType).toBeUndefined();
    expect(request.contents).toContain('title: src/user.js | JavaScript | symbol getUser');
    expect(response.tokenUsage).toBe(42);
  });

  it('uses retrieval query task type for gemini-embedding-001 and the code query prefix for Embedding 2', async () => {
    const client = makeClient(vi.fn().mockResolvedValue({ embeddings: [{ values: validVector() }] }));
    await generateQueryEmbedding('find the parser', { client, model: 'gemini-embedding-001', maxRetries: 0, cacheClient });
    const firstRequest = client.models.embedContent.mock.calls[0][0];
    expect(firstRequest.config.taskType).toBe('CODE_RETRIEVAL_QUERY');

    const embedding2Client = makeClient(vi.fn().mockResolvedValue({ embeddings: [{ values: validVector() }] }));
    await generateQueryEmbedding('find the parser', { client: embedding2Client, maxRetries: 0, cacheClient });
    expect(embedding2Client.models.embedContent.mock.calls[0][0].contents).toContain('task: code retrieval | query:');
  });

  it('retries a provider 429 with backoff and preserves bounded concurrency and result order', async () => {
    const sleep = vi.fn().mockResolvedValue(undefined);
    let active = 0;
    let maximum = 0;
    const client = makeClient(async ({ contents }) => {
      active += 1;
      maximum = Math.max(maximum, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      if (contents.includes('retry-me') && !client.retried) {
        client.retried = true;
        throw Object.assign(new Error('rate limited'), { status: 429 });
      }
      return { embeddings: [{ values: validVector(contents.length / 10) }] };
    });
    const results = await generateBatchEmbeddings(
      ['first', 'retry-me', 'third', 'fourth'].map((content, index) => ({ content, filePath: `${index}.js` })),
      { client, concurrency: 2, sleep, retryBaseMs: 1, maxRetries: 1 },
    );
    expect(sleep).toHaveBeenCalledOnce();
    expect(maximum).toBeLessThanOrEqual(2);
    expect(results.map(({ item }) => item.filePath)).toEqual(['0.js', '1.js', '2.js', '3.js']);
  });
});
