import { createHash } from 'node:crypto';
import { getRedisClient } from '../../config/redis.js';
import { ragConfig } from '../../config/ragConfig.js';
import { findAccessibleRepository } from '../../repositories/repositoryStore.js';
import { AppError } from '../../utils/AppError.js';
import { keywordSearch } from './keywordSearchService.js';
import { reciprocalRankFusion, reduceOverlappingChunks, selectDiverseResults } from './reciprocalRankFusion.js';
import { findReadyIndex, semanticSearch } from './semanticSearchService.js';

const MODES = new Set(['semantic', 'keyword', 'hybrid']);

export async function hybridSearch({
  repositoryId,
  indexId = null,
  query,
  mode = 'hybrid',
  limit = ragConfig.finalRetrievalLimit,
  authorizationScope,
  semanticRetriever = semanticSearch,
  keywordRetriever = keywordSearch,
  repositoryResolver = findAccessibleRepository,
  indexResolver = findReadyIndex,
  cacheClient = getRedisClient,
}) {
  if (!MODES.has(mode)) throw new AppError('Search mode must be semantic, keyword, or hybrid.', 400, 'INVALID_SEARCH_MODE');
  const finalLimit = Number(limit);
  if (!Number.isInteger(finalLimit) || finalLimit < 1 || finalLimit > 50) {
    throw new AppError('Final result limit must be between 1 and 50.', 400, 'INVALID_SEARCH_LIMIT');
  }

  const ownerId = authorizationScope?.ownerId;
  if (!ownerId) throw new AppError('An authorized repository scope is required.', 401, 'SESSION_REQUIRED');
  const repository = await repositoryResolver(repositoryId, ownerId);
  if (!repository) throw new AppError('The requested repository was not found.', 404, 'RESOURCE_NOT_FOUND');
  const selectedIndexId = indexId || repository.active_index_id;
  const index = await indexResolver({ repositoryId, ownerId, indexId: selectedIndexId });
  if ((mode === 'semantic' || mode === 'hybrid')
      && (index.embedding_model !== ragConfig.embeddingModel
        || index.embedding_dimensions !== ragConfig.embeddingDimensions
        || index.embedding_input_version !== ragConfig.embeddingInputVersion)) {
    throw new AppError('The repository index uses a different embedding configuration.', 409, 'EMBEDDING_CONFIGURATION_MISMATCH');
  }
  const normalizedQuery = String(query || '').trim().replace(/\s+/g, ' ');
  const queryHash = createHash('sha256').update(normalizedQuery).digest('hex');
  const cacheConfiguration = [
    mode, finalLimit, ragConfig.vectorSearchLimit, ragConfig.keywordSearchLimit,
    ragConfig.vectorSimilarityThreshold, ragConfig.reciprocalRankFusionK,
    ragConfig.semanticRrfWeight, ragConfig.keywordRrfWeight,
    ragConfig.finalMaxChunksPerFile,
  ].join(':');
  const cacheKey = `codeshield:retrieval:${ownerId}:${repositoryId}:${selectedIndexId}:${cacheConfiguration}:${queryHash}`;
  const redis = cacheClient();
  try {
    const cached = await redis.get(cacheKey);
    if (cached) return JSON.parse(cached);
  } catch {
    // Retrieval proceeds normally when the optional cache is unavailable.
  }

  let semantic = null;
  let keyword = null;
  if (mode === 'semantic') {
    semantic = await semanticRetriever({ repositoryId, indexId, query, limit: ragConfig.vectorSearchLimit, authorizationScope });
  } else if (mode === 'keyword') {
    keyword = await keywordRetriever({ repositoryId, indexId, query, limit: ragConfig.keywordSearchLimit, authorizationScope });
  } else {
    [semantic, keyword] = await Promise.all([
      semanticRetriever({ repositoryId, indexId, query, limit: ragConfig.vectorSearchLimit, authorizationScope }),
      keywordRetriever({ repositoryId, indexId, query, limit: ragConfig.keywordSearchLimit, authorizationScope }),
    ]);
  }

  const metadata = semantic || keyword;
  let ranked = mode === 'semantic'
    ? semantic.results.map((result, index) => ({ ...result, rrfScore: 1 / (ragConfig.reciprocalRankFusionK + index + 1), semanticRank: index + 1, keywordRank: null }))
    : mode === 'keyword'
      ? keyword.results.map((result, index) => ({ ...result, rrfScore: 1 / (ragConfig.reciprocalRankFusionK + index + 1), semanticRank: null, keywordRank: index + 1 }))
      : reciprocalRankFusion({ semantic: semantic.results, keyword: keyword.results }, {
        k: ragConfig.reciprocalRankFusionK,
        weights: { semantic: ragConfig.semanticRrfWeight, keyword: ragConfig.keywordRrfWeight },
      });
  ranked = reduceOverlappingChunks(ranked);
  const results = selectDiverseResults(ranked, { limit: finalLimit, maxPerFile: ragConfig.finalMaxChunksPerFile });
  const response = {
    repositoryId,
    indexId: metadata.indexId,
    commitSha: metadata.commitSha,
    mode,
    candidateCounts: { semantic: semantic?.results.length || 0, keyword: keyword?.results.length || 0 },
    results,
  };
  try {
    await redis.set(cacheKey, JSON.stringify(response), 'EX', ragConfig.retrievalCacheTtlSeconds);
  } catch {
    // Cache writes are best-effort; a Redis outage must not fail search.
  }
  return response;
}
