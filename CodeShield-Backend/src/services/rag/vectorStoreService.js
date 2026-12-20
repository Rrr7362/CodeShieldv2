import { fromSql, toSql } from 'pgvector';
import { pool, withTransaction } from '../../config/database.js';
import { ragConfig } from '../../config/ragConfig.js';
import { AppError } from '../../utils/AppError.js';
import { validateEmbedding } from './embeddingService.js';

function decodeVector(value, dimensions) {
  const vector = Array.isArray(value) ? value : fromSql(value);
  return validateEmbedding(vector, dimensions);
}

function validateHash(value) {
  if (typeof value !== 'string' || !/^[a-f\d]{64}$/i.test(value.trim())) {
    throw new AppError('A valid chunk content hash is required.', 400, 'INVALID_CONTENT_HASH');
  }
  return value.trim().toLowerCase();
}

/** Reuse vectors only when both model and output dimensions match the index. */
export async function getEmbeddingsByContentHash(contentHashes, {
  model = ragConfig.embeddingModel,
  dimensions = ragConfig.embeddingDimensions,
  inputVersion = ragConfig.embeddingInputVersion,
} = {}) {
  const hashes = [...new Set(contentHashes.map(validateHash))];
  if (!hashes.length) return new Map();
  const result = await pool.query(
    `SELECT DISTINCT ON (chunk.content_hash)
            chunk.content_hash, chunk.embedding
       FROM code_chunks chunk
       JOIN repository_indexes source_index ON source_index.id = chunk.repository_index_id
      WHERE chunk.content_hash = ANY($1::char(64)[])
        AND chunk.embedding IS NOT NULL
        AND source_index.embedding_model = $2
        AND source_index.embedding_dimensions = $3
        AND source_index.embedding_input_version = $4
      ORDER BY chunk.content_hash, chunk.created_at DESC`,
    [hashes, model, dimensions, inputVersion],
  );
  return new Map(result.rows.map((row) => [
    row.content_hash.trim().toLowerCase(),
    decodeVector(row.embedding, dimensions),
  ]));
}

export async function getEmbeddingByContentHash(contentHash, options = {}) {
  const cached = await getEmbeddingsByContentHash([contentHash], options);
  return cached.get(validateHash(contentHash)) || null;
}

/** Persist one validated vector, scoped to an authorized repository and index. */
export async function storeEmbedding({
  chunkId,
  indexId,
  repositoryId,
  requestedBy,
  embedding,
  model = ragConfig.embeddingModel,
  dimensions = ragConfig.embeddingDimensions,
  inputVersion = ragConfig.embeddingInputVersion,
  client = pool,
}) {
  const vector = validateEmbedding(embedding, dimensions);
  const result = await client.query(
    `UPDATE code_chunks chunk
        SET embedding = $1::vector
       FROM repository_indexes target_index
      WHERE chunk.id = $2
        AND chunk.repository_index_id = $3
        AND target_index.id = chunk.repository_index_id
        AND target_index.repository_id = $4
        AND target_index.embedding_model = $6
        AND target_index.embedding_dimensions = $7
        AND target_index.embedding_input_version = $8
        AND target_index.status = 'embedding'
        AND EXISTS (
          SELECT 1 FROM repository_access access
           WHERE access.repository_id = target_index.repository_id
             AND access.owner_id = $5
             AND access.access_role IN ('owner', 'editor')
        )
      RETURNING chunk.id`,
    [toSql(vector), chunkId, indexId, repositoryId, requestedBy, model, dimensions, inputVersion],
  );
  if (result.rowCount !== 1) {
    throw new AppError('The embedding target is missing, changed, or inaccessible.', 409, 'EMBEDDING_TARGET_NOT_AVAILABLE');
  }
  return result.rows[0].id;
}

/** Write a bounded group in a short transaction after provider calls have ended. */
export async function storeEmbeddingBatch({
  indexId,
  repositoryId,
  requestedBy,
  embeddings,
  model,
  dimensions,
  inputVersion,
  usage = {},
}) {
  if (!Array.isArray(embeddings) || embeddings.length > ragConfig.embeddingBatchSize) {
    throw new AppError('Embedding write batch exceeds the configured size.', 400, 'INVALID_EMBEDDING_BATCH');
  }
  return withTransaction(async (client) => {
    const stored = [];
    for (const row of embeddings) {
      stored.push(await storeEmbedding({
        ...row,
        indexId,
        repositoryId,
        requestedBy,
        model,
        dimensions,
        inputVersion,
        client,
      }));
    }
    await client.query(
      `UPDATE repository_indexes
          SET embedding_requests = embedding_requests + $2,
              embedding_cache_hits = embedding_cache_hits + $3,
              embedding_tokens = CASE
                WHEN $4::bigint IS NULL THEN embedding_tokens
                ELSE COALESCE(embedding_tokens, 0) + $4::bigint
              END,
              embedding_usage_reported_chunks = embedding_usage_reported_chunks + $5
        WHERE id = $1 AND status = 'embedding'`,
      [indexId, usage.requests || 0, usage.cacheHits || 0, usage.tokens ?? null, usage.reportedChunks || 0],
    );
    return stored;
  });
}
