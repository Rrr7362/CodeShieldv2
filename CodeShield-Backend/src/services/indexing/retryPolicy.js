const TRANSIENT_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'GITHUB_UNREACHABLE',
  'GITHUB_RATE_LIMITED',
  'GEMINI_RATE_LIMITED',
  'GEMINI_UNAVAILABLE',
]);
const PERMANENT_CODES = new Set([
  'GITHUB_AUTH_FAILED',
  'GITHUB_BLOB_TOO_LARGE',
  'GITHUB_METADATA_INCOMPLETE',
  'GITHUB_TREE_INVALID',
  'GITHUB_TREE_TOO_DEEP',
  'INGESTION_PIPELINE_NOT_READY',
  'PRIVATE_REPOSITORIES_NOT_SUPPORTED',
  'REPOSITORY_ACCESS_CHANGED',
  'REPO_TOO_LARGE',
  'REPO_TREE_TRUNCATED',
  'SNAPSHOT_NOT_PINNED',
  'UNKNOWN_JOB_TYPE',
  'UNEXPECTED_ENCODING',
]);

/** Retry provider/network throttling and outages, not invalid input or access failures. */
export function isRetryableIndexingError(error) {
  if (typeof error?.retryable === 'boolean') return error.retryable;
  if (PERMANENT_CODES.has(error?.code)) return false;
  return TRANSIENT_CODES.has(error?.code) || error?.statusCode === 429 || error?.statusCode >= 500;
}

export function normalizeIndexingError(error) {
  return {
    code: typeof error?.code === 'string' ? error.code.slice(0, 80) : 'INDEXING_FAILED',
    message: typeof error?.message === 'string' ? error.message.slice(0, 500) : 'Indexing failed.',
    retryable: isRetryableIndexingError(error),
  };
}
