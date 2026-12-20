import 'dotenv/config';
import { z } from 'zod';

const positiveInteger = (fallback, maximum = Number.MAX_SAFE_INTEGER) =>
  z.coerce.number().int().positive().max(maximum).default(fallback);

const schema = z.object({
  DATABASE_POOL_MAX: positiveInteger(10, 100),
  RAG_ENABLED: z.enum(['true', 'false']).default('false').transform((value) => value === 'true'),
  GEMINI_CHAT_MODEL: z.string().trim().min(1).default('gemini-3.8-flash'),
  GEMINI_EMBEDDING_MODEL: z.string().trim().min(1).default('gemini-embedding-2'),
  // Both supported Gemini Embedding 2 sizes fit pgvector's vector type limit.
  EMBEDDING_DIMENSIONS: z.enum(['768', '1536']).default('768').transform(Number),
  CHUNK_TARGET_TOKENS: positiveInteger(600),
  CHUNK_MAX_TOKENS: positiveInteger(800),
  CHUNK_OVERLAP_TOKENS: z.coerce.number().int().nonnegative().default(80),
  VECTOR_SEARCH_LIMIT: positiveInteger(20),
  VECTOR_SIMILARITY_THRESHOLD: z.coerce.number().min(-1).max(1).default(0.15),
  MAX_SEARCH_QUERY_CHARS: positiveInteger(1_000, 4_000),
  KEYWORD_SEARCH_LIMIT: positiveInteger(20),
  FINAL_RETRIEVAL_LIMIT: positiveInteger(8),
  FINAL_MAX_CHUNKS_PER_FILE: positiveInteger(2, 20),
  RRF_K: positiveInteger(60),
  SEMANTIC_RRF_WEIGHT: z.coerce.number().positive().max(10).default(1),
  KEYWORD_RRF_WEIGHT: z.coerce.number().positive().max(10).default(1),
  MAX_CONTEXT_TOKENS: positiveInteger(12000),
  INDEXING_WORKER_CONCURRENCY: positiveInteger(2, 32),
  MAX_PENDING_INDEXING_JOBS: positiveInteger(200, 10_000),
  DOWNLOAD_CONCURRENCY: positiveInteger(5, 32),
  EMBEDDING_BATCH_SIZE: positiveInteger(10, 100),
  EMBEDDING_CONCURRENCY: positiveInteger(3, 16),
  EMBEDDING_REQUEST_TIMEOUT_MS: positiveInteger(30_000, 120_000),
  EMBEDDING_MAX_RETRIES: z.coerce.number().int().nonnegative().max(8).default(4),
  EMBEDDING_RETRY_BASE_MS: positiveInteger(500, 30_000),
  QUERY_EMBEDDING_CACHE_TTL: positiveInteger(86400),
  RETRIEVAL_CACHE_TTL: positiveInteger(600),
  INDEXING_PROGRESS_TTL: positiveInteger(86400),
  MAX_REPOSITORY_FILES: positiveInteger(10000),
  MAX_REPOSITORY_BYTES: positiveInteger(100_000_000),
  MAX_FILE_BYTES: positiveInteger(1_000_000),
  MAX_REPOSITORY_CHUNKS: positiveInteger(100_000),
  SESSION_SECRET: z.string().default(''),
}).superRefine((value, context) => {
  if (value.CHUNK_OVERLAP_TOKENS >= value.CHUNK_TARGET_TOKENS) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['CHUNK_OVERLAP_TOKENS'],
      message: 'CHUNK_OVERLAP_TOKENS must be less than CHUNK_TARGET_TOKENS',
    });
  }
  if (value.CHUNK_TARGET_TOKENS > value.CHUNK_MAX_TOKENS) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['CHUNK_TARGET_TOKENS'],
      message: 'CHUNK_TARGET_TOKENS must not exceed CHUNK_MAX_TOKENS',
    });
  }
});

const parsed = schema.safeParse(process.env);

if (!parsed.success) {
  const details = parsed.error.issues
    .map(({ path, message }) => `${path.join('.')}: ${message}`)
    .join('; ');
  throw new Error(`Invalid RAG configuration: ${details}`);
}

const values = parsed.data;

export const ragConfig = Object.freeze({
  databasePoolMax: values.DATABASE_POOL_MAX,
  enabled: values.RAG_ENABLED,
  chatModel: values.GEMINI_CHAT_MODEL,
  embeddingModel: values.GEMINI_EMBEDDING_MODEL,
  embeddingDimensions: values.EMBEDDING_DIMENSIONS,
  embeddingInputVersion: 'code-retrieval-v1',
  chunkTargetTokens: values.CHUNK_TARGET_TOKENS,
  chunkMaxTokens: values.CHUNK_MAX_TOKENS,
  chunkOverlapTokens: values.CHUNK_OVERLAP_TOKENS,
  vectorSearchLimit: values.VECTOR_SEARCH_LIMIT,
  vectorSimilarityThreshold: values.VECTOR_SIMILARITY_THRESHOLD,
  maxSearchQueryChars: values.MAX_SEARCH_QUERY_CHARS,
  keywordSearchLimit: values.KEYWORD_SEARCH_LIMIT,
  finalRetrievalLimit: values.FINAL_RETRIEVAL_LIMIT,
  finalMaxChunksPerFile: values.FINAL_MAX_CHUNKS_PER_FILE,
  reciprocalRankFusionK: values.RRF_K,
  semanticRrfWeight: values.SEMANTIC_RRF_WEIGHT,
  keywordRrfWeight: values.KEYWORD_RRF_WEIGHT,
  maxContextTokens: values.MAX_CONTEXT_TOKENS,
  indexingWorkerConcurrency: values.INDEXING_WORKER_CONCURRENCY,
  maxPendingIndexingJobs: values.MAX_PENDING_INDEXING_JOBS,
  downloadConcurrency: values.DOWNLOAD_CONCURRENCY,
  embeddingBatchSize: values.EMBEDDING_BATCH_SIZE,
  embeddingConcurrency: values.EMBEDDING_CONCURRENCY,
  embeddingRequestTimeoutMs: values.EMBEDDING_REQUEST_TIMEOUT_MS,
  embeddingMaxRetries: values.EMBEDDING_MAX_RETRIES,
  embeddingRetryBaseMs: values.EMBEDDING_RETRY_BASE_MS,
  queryEmbeddingCacheTtlSeconds: values.QUERY_EMBEDDING_CACHE_TTL,
  retrievalCacheTtlSeconds: values.RETRIEVAL_CACHE_TTL,
  indexingProgressTtlSeconds: values.INDEXING_PROGRESS_TTL,
  maxRepositoryFiles: values.MAX_REPOSITORY_FILES,
  maxRepositoryBytes: values.MAX_REPOSITORY_BYTES,
  maxFileBytes: values.MAX_FILE_BYTES,
  maxRepositoryChunks: values.MAX_REPOSITORY_CHUNKS,
  sessionSecret: values.SESSION_SECRET,
});
