import { describe, expect, it, vi } from 'vitest';
import { needsQueryRewrite, rewriteFollowUpQuery } from '../../src/services/rag/queryRewriteService.js';

describe('follow-up retrieval query rewriting', () => {
  it('skips a model request for standalone questions', async () => {
    const modelClient = { models: { generateContent: vi.fn() } };
    const question = 'Where is the API key validated?';
    expect(needsQueryRewrite(question, [{ role: 'user', content: 'hello' }])).toBe(false);
    await expect(rewriteFollowUpQuery({ question, history: [], modelClient })).resolves.toBe(question);
    expect(modelClient.models.generateContent).not.toHaveBeenCalled();
  });

  it('rewrites ambiguous follow-ups and falls back when the model returns an oversized value', async () => {
    const modelClient = { models: { generateContent: vi.fn().mockResolvedValue({ text: 'Where is the refresh token stored?' }) } };
    const history = [{ role: 'assistant', content: 'Tokens are handled in the session service.' }];
    await expect(rewriteFollowUpQuery({ question: 'Where is it stored?', history, modelClient })).resolves.toBe('Where is the refresh token stored?');
    modelClient.models.generateContent.mockResolvedValue({ text: 'x'.repeat(1001) });
    await expect(rewriteFollowUpQuery({ question: 'Where is it stored?', history, modelClient })).resolves.toBe('Where is it stored?');
  });
});
