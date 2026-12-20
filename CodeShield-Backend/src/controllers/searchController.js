import { z } from 'zod';
import { ragConfig } from '../config/ragConfig.js';
import { hybridSearch } from '../services/rag/hybridSearchService.js';
import { AppError } from '../utils/AppError.js';

const schema = z.object({
  query: z.string().trim().min(1).max(4_000),
  indexId: z.string().uuid().optional(),
  mode: z.enum(['semantic', 'keyword', 'hybrid']).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
}).strict();

export async function semanticSearchController(req, res, next) {
  try {
    if (!ragConfig.enabled) {
      throw new AppError('Repository search is disabled. Set RAG_ENABLED=true after local services are ready.', 503, 'RAG_DISABLED');
    }
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) throw new AppError('A valid search query is required.', 400, 'INVALID_SEARCH_QUERY');
    if (parsed.data.query.length > ragConfig.maxSearchQueryChars) {
      throw new AppError('Search query exceeds the configured length limit.', 400, 'INVALID_SEARCH_QUERY');
    }
    const result = await hybridSearch({
      repositoryId: req.params.repositoryId,
      ...parsed.data,
      authorizationScope: { ownerId: req.auth.ownerId },
    });
    return res.status(200).json({ success: true, data: result });
  } catch (error) {
    return next(error);
  }
}
