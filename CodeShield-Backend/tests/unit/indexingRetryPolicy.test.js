import { describe, expect, it } from 'vitest';
import { isRetryableIndexingError, normalizeIndexingError } from '../../src/services/indexing/retryPolicy.js';
import { deterministicQueueJobId } from '../../src/services/indexing/indexingJobService.js';

describe('indexing retry policy', () => {
  it('uses a deterministic BullMQ identifier per persisted job attempt', () => {
    const jobId = '550e8400-e29b-41d4-a716-446655440000';
    expect(deterministicQueueJobId(jobId)).toBe('550e8400-e29b-41d4-a716-446655440000-1');
    expect(deterministicQueueJobId(jobId, 2)).toBe('550e8400-e29b-41d4-a716-446655440000-2');
  });

  it('retries transient GitHub and network failures', () => {
    expect(isRetryableIndexingError({ code: 'GITHUB_UNREACHABLE' })).toBe(true);
    expect(isRetryableIndexingError({ code: 'ECONNRESET' })).toBe(true);
    expect(isRetryableIndexingError({ statusCode: 429 })).toBe(true);
  });

  it('does not retry invalid, access, or not-yet-implemented work', () => {
    expect(isRetryableIndexingError({ code: 'GITHUB_ACCESS_DENIED', statusCode: 403 })).toBe(false);
    expect(isRetryableIndexingError({ code: 'INGESTION_PIPELINE_NOT_READY', statusCode: 503 })).toBe(false);
    expect(isRetryableIndexingError({ retryable: false, statusCode: 503 })).toBe(false);
  });

  it('normalizes failure details before persisting them', () => {
    expect(normalizeIndexingError({ code: 'GITHUB_RATE_LIMITED', message: 'Wait', statusCode: 429 })).toEqual({
      code: 'GITHUB_RATE_LIMITED',
      message: 'Wait',
      retryable: true,
    });
    expect(normalizeIndexingError({ code: 'X'.repeat(200), message: 'Y'.repeat(700) }).code).toHaveLength(80);
  });
});
