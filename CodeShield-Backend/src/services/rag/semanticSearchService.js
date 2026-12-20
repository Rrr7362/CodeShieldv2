import { toSql } from 'pgvector';
import { pool } from '../../config/database.js';
import { ragConfig } from '../../config/ragConfig.js';
import { findAccessibleRepository } from '../../repositories/repositoryStore.js';
import { generateQueryEmbedding } from './embeddingService.js';
import { AppError } from '../../utils/AppError.js';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function validateSearchInput({ repositoryId, indexId, query, limit }) {
  if (!UUID_PATTERN.test(repositoryId || '')) throw new AppError('A valid repository ID is required.', 400, 'INVALID_REPOSITORY_ID');
  if (indexId != null && !UUID_PATTERN.test(indexId)) throw new AppError('A valid index ID is required.', 400, 'INVALID_INDEX_ID');
  const text = typeof query === 'string' ? query.trim() : '';
  if (!text || text.length > ragConfig.maxSearchQueryChars) {
    throw new AppError('Search query is required and must be within the configured length limit.', 400, 'INVALID_SEARCH_QUERY');
  }
  const resultLimit = limit == null ? ragConfig.vectorSearchLimit : Number(limit);
  if (!Number.isInteger(resultLimit) || resultLimit < 1 || resultLimit > 100) {
    throw new AppError('Search result limit must be between 1 and 100.', 400, 'INVALID_SEARCH_LIMIT');
  }
  return { query: text, limit: resultLimit };
}

async function findReadyIndex({ repositoryId, ownerId, indexId }) {
  const result = await pool.query(
    `SELECT ri.id, ri.repository_id, ri.commit_sha, ri.embedding_model,
            ri.embedding_dimensions, ri.embedding_input_version
       FROM repositories r
       JOIN repository_access a ON a.repository_id = r.id
       JOIN repository_index_access index_access
         ON index_access.repository_id = r.id AND index_access.owner_id = a.owner_id
       JOIN repository_indexes ri
         ON ri.id = COALESCE($3::uuid, r.active_index_id)
        AND ri.repository_id = r.id
        AND index_access.repository_index_id = ri.id
      WHERE r.id = $1 AND a.owner_id = $2 AND ri.status = 'ready'`,
    [repositoryId, ownerId, indexId || null],
  );
  if (!result.rowCount) {
    throw new AppError('No searchable repository index was found. Index the repository first.', 409, 'REPOSITORY_NOT_INDEXED');
  }
  return result.rows[0];
}

/** Repository-specific exact cosine search; authorization and index filters run before ranking. */
export async function semanticSearch({
  repositoryId,
  indexId = null,
  query,
  limit,
  authorizationScope,
  embeddingGenerator = generateQueryEmbedding,
}) {
  const input = validateSearchInput({ repositoryId, indexId, query, limit });
  const ownerId = authorizationScope?.ownerId;
  if (!ownerId) throw new AppError('An authorized repository scope is required.', 401, 'SESSION_REQUIRED');
  const repository = await findAccessibleRepository(repositoryId, ownerId);
  if (!repository) throw new AppError('The requested repository was not found.', 404, 'RESOURCE_NOT_FOUND');
  const index = await findReadyIndex({ repositoryId, ownerId, indexId });
  if (index.embedding_model !== ragConfig.embeddingModel
      || index.embedding_dimensions !== ragConfig.embeddingDimensions
      || index.embedding_input_version !== ragConfig.embeddingInputVersion) {
    throw new AppError('The repository index uses a different embedding configuration.', 409, 'EMBEDDING_CONFIGURATION_MISMATCH');
  }

  // The remote provider call is deliberately outside a database transaction.
  const vector = await embeddingGenerator(input.query, {
    model: index.embedding_model,
    dimensions: index.embedding_dimensions,
  });
  const resultLimit = input.limit;
  const client = await pool.connect();
  let transactionOpen = false;
  try {
    await client.query('BEGIN');
    transactionOpen = true;
    // HNSW can underfill results after repository_id filters are applied. Until
    // iterative filtered scans are enabled and measured, force an exact scan.
    await client.query('SET LOCAL enable_indexscan = off');
    const result = await client.query(
      `SELECT chunk.id AS chunk_id, chunk.content, chunk.symbol_name, chunk.class_name,
              chunk.chunk_type, chunk.start_line, chunk.end_line,
              file.file_path, file.language, ri.commit_sha,
              (1 - (chunk.embedding <=> $1::vector))::double precision AS similarity
         FROM code_chunks chunk
         JOIN repository_files file ON file.id = chunk.repository_file_id
         JOIN repository_indexes ri ON ri.id = chunk.repository_index_id
        WHERE chunk.repository_index_id = $2
          AND ri.repository_id = $3
          AND ri.status = 'ready'
          AND chunk.embedding IS NOT NULL
        ORDER BY chunk.embedding <=> $1::vector, chunk.id
        LIMIT $4`,
      [toSql(vector), index.id, repositoryId, resultLimit],
    );
    await client.query('COMMIT');
    transactionOpen = false;
    const candidates = result.rows;
    const results = candidates
      .filter((row) => Number(row.similarity) >= ragConfig.vectorSimilarityThreshold)
      .map((row) => ({
        chunkId: row.chunk_id,
        filePath: row.file_path,
        language: row.language,
        symbolName: row.symbol_name,
        className: row.class_name,
        chunkType: row.chunk_type,
        startLine: row.start_line,
        endLine: row.end_line,
        similarity: Number(Number(row.similarity).toFixed(6)),
        content: row.content,
        commitSha: row.commit_sha,
      }));
    return {
      repositoryId,
      indexId: index.id,
      commitSha: index.commit_sha,
      mode: 'semantic',
      candidateCount: candidates.length,
      threshold: ragConfig.vectorSimilarityThreshold,
      results,
    };
  } catch (error) {
    if (transactionOpen) await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export { findReadyIndex, validateSearchInput };
