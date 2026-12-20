import { pool } from '../../config/database.js';
import { ragConfig } from '../../config/ragConfig.js';
import { findAccessibleRepository } from '../../repositories/repositoryStore.js';
import { AppError } from '../../utils/AppError.js';
import { findReadyIndex, validateSearchInput } from './semanticSearchService.js';

const STOP_WORDS = new Set(['a', 'an', 'and', 'are', 'does', 'do', 'for', 'from', 'how', 'in', 'is', 'me', 'of', 'on', 'or', 'the', 'to', 'what', 'where', 'which', 'who', 'why']);

/** Split camelCase, acronym boundaries, snake_case, paths, and punctuation for lexical search. */
export function normalizeIdentifierQuery(query) {
  return String(query || '')
    .replace(/([a-z\d])([A-Z])/g, '$1 $2')
    .replace(/([A-Z])([A-Z][a-z])/g, '$1 $2')
    .replace(/[_./\\-]+/g, ' ')
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function buildKeywordTsQuery(query) {
  return normalizeIdentifierQuery(query)
    .split(' ')
    .filter((term) => term && !STOP_WORDS.has(term.toLowerCase()))
    .map((term) => term.toLowerCase())
    .filter((term, index, terms) => terms.indexOf(term) === index)
    .join(' | ');
}

export async function keywordSearch({ repositoryId, indexId = null, query, limit, authorizationScope }) {
  const input = validateSearchInput({ repositoryId, indexId, query, limit });
  const ownerId = authorizationScope?.ownerId;
  if (!ownerId) throw new AppError('An authorized repository scope is required.', 401, 'SESSION_REQUIRED');
  const repository = await findAccessibleRepository(repositoryId, ownerId);
  if (!repository) throw new AppError('The requested repository was not found.', 404, 'RESOURCE_NOT_FOUND');
  const index = await findReadyIndex({ repositoryId, ownerId, indexId });
  const keywordTsQuery = buildKeywordTsQuery(input.query);

  const result = await pool.query(
    `WITH search_terms AS (
       SELECT CASE WHEN $1 = '' THEN ''::tsquery ELSE to_tsquery('english', $1) END AS normalized_query,
              plainto_tsquery('english', $2) AS original_query,
              lower($2) AS exact_query
     ), ranked AS (
       SELECT chunk.id AS chunk_id, chunk.content, chunk.symbol_name, chunk.class_name,
              chunk.chunk_type, chunk.start_line, chunk.end_line,
              file.file_path, file.language, ri.commit_sha,
              (lower(coalesce(chunk.symbol_name, '')) = search_terms.exact_query) AS exact_symbol,
              (lower(coalesce(chunk.class_name, '')) = search_terms.exact_query) AS exact_class,
              (lower(file.file_path) = search_terms.exact_query) AS exact_path,
              (
                CASE
                  WHEN lower(coalesce(chunk.symbol_name, '')) = search_terms.exact_query THEN 4.0
                  WHEN lower(coalesce(chunk.class_name, '')) = search_terms.exact_query THEN 3.0
                  WHEN lower(file.file_path) = search_terms.exact_query THEN 2.5
                  ELSE 0.0
                END
                + greatest(
                    ts_rank_cd(chunk.search_vector, search_terms.normalized_query),
                    ts_rank_cd(chunk.search_vector, search_terms.original_query),
                    ts_rank_cd(
                      to_tsvector('english', normalize_code_identifiers(file.file_path)),
                      search_terms.normalized_query
                    )
                  )
              )::double precision AS keyword_score
         FROM code_chunks chunk
         JOIN repository_files file ON file.id = chunk.repository_file_id
         JOIN repository_indexes ri ON ri.id = chunk.repository_index_id
         CROSS JOIN search_terms
        WHERE chunk.repository_index_id = $3
          AND ri.repository_id = $4
          AND ri.status = 'ready'
          AND (
            chunk.search_vector @@ search_terms.normalized_query
            OR chunk.search_vector @@ search_terms.original_query
            OR to_tsvector('english', normalize_code_identifiers(file.file_path)) @@ search_terms.normalized_query
            OR lower(coalesce(chunk.symbol_name, '')) = search_terms.exact_query
            OR lower(coalesce(chunk.class_name, '')) = search_terms.exact_query
            OR lower(file.file_path) = search_terms.exact_query
            OR position(search_terms.exact_query in lower(file.file_path)) > 0
          )
     )
     SELECT * FROM ranked
      ORDER BY exact_symbol DESC, exact_class DESC, exact_path DESC, keyword_score DESC, chunk_id
      LIMIT $5`,
    [keywordTsQuery, input.query, index.id, repositoryId, input.limit],
  );

  return {
    repositoryId,
    indexId: index.id,
    commitSha: index.commit_sha,
    mode: 'keyword',
    results: result.rows.map((row) => ({
      chunkId: row.chunk_id,
      filePath: row.file_path,
      language: row.language,
      symbolName: row.symbol_name,
      className: row.class_name,
      chunkType: row.chunk_type,
      startLine: row.start_line,
      endLine: row.end_line,
      keywordScore: Number(Number(row.keyword_score).toFixed(8)),
      content: row.content,
      commitSha: row.commit_sha,
    })),
  };
}
