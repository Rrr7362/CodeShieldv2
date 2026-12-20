import { pool, withTransaction } from '../../config/database.js';
import { ragConfig } from '../../config/ragConfig.js';
import { AppError } from '../../utils/AppError.js';
import { generateBatchEmbeddings } from '../rag/embeddingService.js';
import { getEmbeddingsByContentHash, storeEmbeddingBatch } from '../rag/vectorStoreService.js';

async function getAuthorizedIndex({ indexId, repositoryId, requestedBy }) {
  const result = await pool.query(
      `SELECT id, repository_id, status, embedding_model, embedding_dimensions,
              embedding_input_version, total_chunks
       FROM repository_indexes
      WHERE id = $1 AND repository_id = $2
        AND EXISTS (
          SELECT 1 FROM repository_access access
           WHERE access.repository_id = repository_indexes.repository_id
             AND access.owner_id = $3
             AND access.access_role IN ('owner', 'editor')
        )`,
    [indexId, repositoryId, requestedBy],
  );
  if (result.rowCount !== 1) {
    throw new AppError('Repository access is required to generate embeddings.', 403, 'REPOSITORY_ACCESS_CHANGED');
  }
  return result.rows[0];
}

async function publishReadyIndex({ jobId, indexId, repositoryId, requestedBy, model, dimensions, expectedChunks }) {
  return withTransaction(async (client) => {
    const locked = await client.query(
      `SELECT id FROM repository_indexes
        WHERE id = $1 AND repository_id = $2 AND status = 'embedding'
          AND embedding_model = $4 AND embedding_dimensions = $5
          AND embedding_input_version = $6
          AND EXISTS (
            SELECT 1 FROM repository_access access
             WHERE access.repository_id = repository_indexes.repository_id
               AND access.owner_id = $3
               AND access.access_role IN ('owner', 'editor')
          )
        FOR UPDATE`,
      [indexId, repositoryId, requestedBy, model, dimensions, ragConfig.embeddingInputVersion],
    );
    if (locked.rowCount !== 1) {
      throw new AppError('The repository index changed or access was revoked before publishing.', 409, 'REPOSITORY_ACCESS_CHANGED');
    }

    const validation = await client.query(
      `SELECT count(*)::integer AS total_chunks,
              count(*) FILTER (WHERE chunk.embedding IS NULL)::integer AS missing_embeddings,
              count(*) FILTER (
                WHERE chunk.embedding IS NOT NULL AND vector_dims(chunk.embedding) <> $2
              )::integer AS invalid_dimensions
         FROM code_chunks chunk
        WHERE chunk.repository_index_id = $1`,
      [indexId, dimensions],
    );
    const counts = validation.rows[0];
    if (counts.total_chunks !== expectedChunks || counts.missing_embeddings !== 0 || counts.invalid_dimensions !== 0) {
      throw new AppError('The repository index failed its final embedding validation.', 500, 'EMBEDDING_VALIDATION_FAILED');
    }

    await client.query(
      `UPDATE repository_files SET indexing_status = 'embedded'
        WHERE repository_index_id = $1 AND indexing_status = 'chunked'`,
      [indexId],
    );
    await client.query(
      `UPDATE repository_indexes
          SET status = 'ready', indexed_files = (
                SELECT count(*)::integer FROM repository_files
                 WHERE repository_index_id = $1 AND indexing_status = 'embedded'
              ),
              completed_at = now()
        WHERE id = $1 AND status = 'embedding'`,
      [indexId],
    );
    await client.query(
      `UPDATE repositories SET active_index_id = $2, updated_at = now()
        WHERE id = $1
          AND EXISTS (
            SELECT 1 FROM repository_indexes candidate
             WHERE candidate.id = $2 AND candidate.repository_id = repositories.id
               AND (
                 repositories.active_index_id IS NULL
                 OR candidate.created_at >= (
                   SELECT active_index.created_at FROM repository_indexes active_index
                    WHERE active_index.id = repositories.active_index_id
                 )
               )
          )`,
      [repositoryId, indexId],
    );
    const completed = await client.query(
      `UPDATE indexing_jobs
          SET status = 'completed', progress = 100, current_stage = 'embedding-completed', completed_at = now()
        WHERE id = $1 AND repository_id = $2 AND repository_index_id = $3
          AND requested_by = $4 AND status = 'active' AND cancel_requested_at IS NULL
        RETURNING id`,
      [jobId, repositoryId, indexId, requestedBy],
    );
    if (completed.rowCount !== 1) {
      throw Object.assign(new Error('Indexing was cancelled before the index could be published.'), {
        code: 'INDEXING_CANCELLED', retryable: false,
      });
    }
  });
}

/** Embed, validate, and atomically publish a fully searchable repository index. */
export async function embedRepositoryIndex({ jobId, indexId, repositoryId, requestedBy, onProgress = async () => {} }) {
  const index = await getAuthorizedIndex({ indexId, repositoryId, requestedBy });
  if (index.status === 'ready') return { status: 'ready', alreadyReady: true, totalChunks: index.total_chunks };
  if (index.status !== 'embedding') {
    throw new AppError('The repository index must finish chunking before embeddings start.', 409, 'INDEX_NOT_CHUNKED');
  }
  if (index.embedding_model !== ragConfig.embeddingModel || index.embedding_dimensions !== ragConfig.embeddingDimensions) {
    throw new AppError('Embedding settings changed after this index was created.', 409, 'EMBEDDING_CONFIGURATION_CHANGED');
  }
  if (index.embedding_input_version !== ragConfig.embeddingInputVersion) {
    throw new AppError('Embedding input format changed after this index was created.', 409, 'EMBEDDING_CONFIGURATION_CHANGED');
  }

  let completedChunks = 0;
  let apiRequests = 0;
  let cacheHits = 0;
  let reportedTokens = 0;
  let usageReportedChunks = 0;
  let lastChunkId = null;
  const batchSize = ragConfig.embeddingBatchSize;

  await onProgress({ percent: 92, stage: 'embedding-started', completedChunks, totalChunks: index.total_chunks });
  while (true) {
    const batch = await pool.query(
      `SELECT chunk.id, chunk.content_hash, chunk.content, chunk.symbol_name, chunk.class_name,
              file.file_path, file.language
         FROM code_chunks chunk
         JOIN repository_files file ON file.id = chunk.repository_file_id
        WHERE chunk.repository_index_id = $1 AND chunk.embedding IS NULL
          AND ($2::uuid IS NULL OR chunk.id > $2::uuid)
        ORDER BY chunk.id
        LIMIT $3`,
      [indexId, lastChunkId, batchSize],
    );
    if (!batch.rows.length) break;
    lastChunkId = batch.rows.at(-1).id;
    await onProgress({
      percent: 92 + Math.floor((completedChunks / Math.max(index.total_chunks, 1)) * 7),
      stage: 'embedding-documents',
      completedChunks,
      totalChunks: index.total_chunks,
    });

    const documents = batch.rows.map((row) => ({
      id: row.id,
      contentHash: row.content_hash.trim(),
      content: row.content,
      filePath: row.file_path,
      language: row.language,
      symbolName: row.symbol_name,
      className: row.class_name,
    }));
    const cached = await getEmbeddingsByContentHash(documents.map((document) => document.contentHash), {
      model: index.embedding_model,
      dimensions: index.embedding_dimensions,
      inputVersion: index.embedding_input_version,
    });
    const embeddingRows = [];
    const uncached = [];
    for (const document of documents) {
      const embedding = cached.get(document.contentHash.toLowerCase());
      if (embedding) embeddingRows.push({ chunkId: document.id, embedding });
      else uncached.push(document);
    }

    const generated = uncached.length
      ? await generateBatchEmbeddings(uncached)
      : [];
    embeddingRows.push(...generated.map(({ item, embedding }) => ({ chunkId: item.id, embedding })));
    const tokenValues = generated.map(({ tokenUsage }) => tokenUsage).filter(Number.isSafeInteger);
    const usage = {
      requests: generated.length,
      cacheHits: documents.length - uncached.length,
      tokens: tokenValues.length ? tokenValues.reduce((sum, tokens) => sum + tokens, 0) : null,
      reportedChunks: tokenValues.length,
    };
    await storeEmbeddingBatch({
      indexId,
      repositoryId,
      requestedBy,
      embeddings: embeddingRows,
      model: index.embedding_model,
      dimensions: index.embedding_dimensions,
      inputVersion: index.embedding_input_version,
      usage,
    });

    completedChunks += documents.length;
    apiRequests += usage.requests;
    cacheHits += usage.cacheHits;
    reportedTokens += usage.tokens || 0;
    usageReportedChunks += usage.reportedChunks;
    await onProgress({
      percent: Math.min(99, 92 + Math.floor((completedChunks / Math.max(index.total_chunks, 1)) * 7)),
      stage: 'embedding-documents',
      completedChunks,
      totalChunks: index.total_chunks,
      apiRequests,
      cacheHits,
    });
  }

  await onProgress({
    percent: 99,
    stage: 'embedding-validating',
    completedChunks: index.total_chunks,
    totalChunks: index.total_chunks,
  });
  await publishReadyIndex({ jobId, indexId, repositoryId, requestedBy,
    model: index.embedding_model, dimensions: index.embedding_dimensions, expectedChunks: index.total_chunks });
  return {
    status: 'ready',
    totalChunks: index.total_chunks,
    apiRequests,
    cacheHits,
    reportedEmbeddingTokens: usageReportedChunks ? reportedTokens : null,
    usageReportedChunks,
  };
}
