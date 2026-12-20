import { GoogleGenAI } from '@google/genai';
import { createHash } from 'node:crypto';
import { getRedisClient } from '../../config/redis.js';
import { ragConfig } from '../../config/ragConfig.js';
import { AppError } from '../../utils/AppError.js';

const LEGACY_EMBEDDING_MODEL = 'gemini-embedding-001';
let defaultClient;

function getClient(client) {
  if (client) return client;
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new AppError('GEMINI_API_KEY is required to generate repository embeddings.', 503, 'GEMINI_API_KEY_MISSING');
  defaultClient ||= new GoogleGenAI({ apiKey });
  return defaultClient;
}

function documentTitle(chunk) {
  const labels = [
    chunk.filePath || 'unknown file',
    chunk.language || 'unknown language',
    chunk.className ? `class ${chunk.className}` : null,
    chunk.symbolName ? `symbol ${chunk.symbolName}` : null,
  ].filter(Boolean);
  return labels.join(' | ');
}

export function buildDocumentEmbeddingInput(chunk) {
  const title = documentTitle(chunk);
  const source = String(chunk.content || '').trim();
  if (!source) throw new AppError('Cannot embed an empty code chunk.', 400, 'EMPTY_EMBEDDING_INPUT');
  return { title, text: `title: ${title} | text: ${source}` };
}

export function buildQueryEmbeddingInput(query) {
  const question = String(query || '').trim();
  if (!question) throw new AppError('A search query is required.', 400, 'EMPTY_EMBEDDING_QUERY');
  return `task: code retrieval | query: ${question}`;
}

/** Reject malformed or schema-incompatible vectors before they reach pgvector. */
export function validateEmbedding(values, dimensions = ragConfig.embeddingDimensions) {
  if (!Array.isArray(values) || values.length !== dimensions
      || values.some((value) => typeof value !== 'number' || !Number.isFinite(value))) {
    throw new AppError('The embedding provider returned a vector with an invalid shape or value.', 502, 'INVALID_EMBEDDING');
  }
  if (values.every((value) => value === 0)) {
    throw new AppError('The embedding provider returned a zero vector.', 502, 'INVALID_EMBEDDING');
  }
  return values;
}

function normalizeProviderError(error) {
  const statusCode = Number(error?.statusCode || error?.status || 0);
  const networkCode = error?.code || error?.cause?.code;
  const retryableNetworkError = [
    'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EAI_AGAIN',
    'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'ABORT_ERR',
  ].includes(networkCode);
  if (statusCode === 429) {
    return Object.assign(new Error('Gemini embedding rate limit was reached.'), {
      code: 'GEMINI_RATE_LIMITED', statusCode, retryable: true,
    });
  }
  if (statusCode >= 500 || statusCode === 408 || retryableNetworkError) {
    return Object.assign(new Error('Gemini embedding service is temporarily unavailable.'), {
      code: 'GEMINI_UNAVAILABLE', statusCode: statusCode || undefined, retryable: true,
    });
  }
  return Object.assign(new Error('Gemini rejected the embedding request.'), {
    code: 'GEMINI_EMBEDDING_REQUEST_FAILED', statusCode: statusCode || undefined, retryable: false,
  });
}

const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

async function embedText(text, { taskType, title, model = ragConfig.embeddingModel, dimensions = ragConfig.embeddingDimensions, client, timeoutMs = ragConfig.embeddingRequestTimeoutMs, maxRetries = ragConfig.embeddingMaxRetries, retryBaseMs = ragConfig.embeddingRetryBaseMs, sleep = delay } = {}) {
  const ai = getClient(client);
  const config = {
    outputDimensionality: dimensions,
    httpOptions: { timeout: timeoutMs },
  };
  // Gemini Embedding 2 accepts task instructions in text, while the preceding
  // embedding model uses the dedicated taskType parameter.
  if (model === LEGACY_EMBEDDING_MODEL) {
    config.taskType = taskType;
    if (title && taskType === 'RETRIEVAL_DOCUMENT') config.title = title;
  }

  for (let attempt = 0; ; attempt += 1) {
    try {
      const response = await ai.models.embedContent({ model, contents: text, config });
      if (response?.embeddings?.length !== 1) {
        throw new AppError('Gemini returned an unexpected number of embeddings.', 502, 'INVALID_EMBEDDING');
      }
      const embedding = validateEmbedding(response.embeddings[0]?.values, dimensions);
      const rawTokens = response.usageMetadata?.promptTokenCount;
      const tokenUsage = Number.isSafeInteger(rawTokens) && rawTokens >= 0 ? rawTokens : null;
      return { embedding, tokenUsage };
    } catch (error) {
      if (error.code === 'INVALID_EMBEDDING') throw error;
      const normalized = error.retryable === false ? error : normalizeProviderError(error);
      if (!normalized.retryable || attempt >= maxRetries) throw normalized;
      const backoff = Math.min(retryBaseMs * (2 ** attempt), 30_000);
      const jitter = Math.floor(Math.random() * Math.min(250, Math.ceil(backoff * 0.2)));
      await sleep(backoff + jitter);
    }
  }
}

export async function generateDocumentEmbedding(chunk, options = {}) {
  const { title, text } = buildDocumentEmbeddingInput(chunk);
  return embedText(text, { ...options, title, taskType: 'RETRIEVAL_DOCUMENT' });
}

export async function generateQueryEmbedding(query, options = {}) {
  const { cacheClient = getRedisClient, ...embeddingOptions } = options;
  const model = embeddingOptions.model || ragConfig.embeddingModel;
  const dimensions = embeddingOptions.dimensions || ragConfig.embeddingDimensions;
  const normalizedQuery = query.trim().replace(/\s+/g, ' ');
  const text = buildQueryEmbeddingInput(normalizedQuery);
  const digest = createHash('sha256').update(normalizedQuery).digest('hex');
  const cacheKey = `codeshield:query-embedding:${model}:${dimensions}:${ragConfig.embeddingInputVersion}:${digest}`;
  const redis = cacheClient();
  try {
    const cached = await redis.get(cacheKey);
    if (cached) {
      const vector = JSON.parse(cached);
      return validateEmbedding(vector, dimensions);
    }
  } catch {
    // Redis is an optional performance dependency. A cache outage must not
    // prevent local search from reaching Gemini.
  }
  const result = await embedText(text, { ...embeddingOptions, taskType: 'CODE_RETRIEVAL_QUERY' });
  try {
    await redis.set(cacheKey, JSON.stringify(result.embedding), 'EX', ragConfig.queryEmbeddingCacheTtlSeconds);
  } catch {
    // Search remains available when Redis is offline or its cache is full.
  }
  return result.embedding;
}

/**
 * Embed each document independently with bounded concurrency. Gemini Embedding 2
 * aggregates multiple raw inputs into one vector, so this function intentionally
 * makes one SDK request per chunk while batching work at the application layer.
 */
export async function generateBatchEmbeddings(chunks, { concurrency = ragConfig.embeddingConcurrency, ...options } = {}) {
  if (!Array.isArray(chunks)) throw new AppError('Embedding batch must be an array.', 400, 'INVALID_EMBEDDING_BATCH');
  const results = new Array(chunks.length);
  let nextIndex = 0;
  let failure = null;
  const workerCount = Math.min(Math.max(1, concurrency), chunks.length);
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (!failure && nextIndex < chunks.length) {
      const index = nextIndex;
      nextIndex += 1;
      try {
        results[index] = {
          item: chunks[index],
          ...(await generateDocumentEmbedding(chunks[index], options)),
        };
      } catch (error) {
        failure ||= error;
      }
    }
  }));
  if (failure) throw failure;
  return results;
}
