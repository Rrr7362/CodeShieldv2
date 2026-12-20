import { getRepositoryChunk } from '../services/rag/conversationService.js';

export async function getRepositoryChunkController(req, res, next) {
  try {
    const chunk = await getRepositoryChunk({
      repositoryId: req.params.repositoryId,
      chunkId: req.params.chunkId,
      ownerId: req.auth.ownerId,
    });
    return res.status(200).json({ success: true, data: chunk });
  } catch (error) {
    return next(error);
  }
}
