import { z } from 'zod';
import { ragConfig } from '../config/ragConfig.js';
import {
  cancelRepositoryIndexingJob,
  getIndexingJobBroadcastState,
  getRepositoryIndexingStatus,
} from '../services/indexing/indexingJobService.js';
import { requestPublicRepositoryIndex } from '../services/indexing/repositoryIngestionService.js';
import {
  deleteRepositoryIndexForOwner,
  listRepositoryIndexesForOwner,
} from '../services/indexing/repositoryIndexLibraryService.js';
import { AppError } from '../utils/AppError.js';
import { publishJobEvent } from '../socket/indexingEvents.js';

const indexRequestSchema = z.object({
  repositoryUrl: z.string().trim().min(1).max(2_048),
}).strict();

function requireRagEnabled() {
  if (!ragConfig.enabled) {
    throw new AppError('Repository indexing is disabled. Set RAG_ENABLED=true after local services are ready.', 503, 'RAG_DISABLED');
  }
}

export async function createIndexingJobController(req, res, next) {
  try {
    requireRagEnabled();
    const input = indexRequestSchema.safeParse(req.body);
    if (!input.success) {
      throw new AppError('A GitHub repository URL is required.', 400, 'INVALID_INDEX_REQUEST');
    }
    const result = await requestPublicRepositoryIndex({
      ...input.data,
      requestedBy: req.auth.ownerId,
    });
    return res.status(result.reused ? 200 : 202).json({
      success: true,
      data: {
        repositoryId: result.repositoryId,
        indexId: result.indexId,
        jobId: result.jobId,
        status: result.status,
        repositoryUrl: result.githubUrl,
        commitSha: result.commitSha,
      },
    });
  } catch (error) {
    return next(error);
  }
}

export async function getRepositoryIndexingStatusController(req, res, next) {
  try {
    const status = await getRepositoryIndexingStatus(req.params.repositoryId, req.auth.ownerId);
    return res.status(200).json({ success: true, data: status });
  } catch (error) {
    return next(error);
  }
}

export async function listMyRepositoryIndexesController(req, res, next) {
  try {
    const indexes = await listRepositoryIndexesForOwner(req.auth.ownerId);
    return res.status(200).json({ success: true, data: indexes });
  } catch (error) {
    return next(error);
  }
}

export async function deleteMyRepositoryIndexController(req, res, next) {
  try {
    if (!z.string().uuid().safeParse(req.params.indexId).success) {
      throw new AppError('A valid repository index ID is required.', 400, 'INVALID_INDEX_ID');
    }
    const result = await deleteRepositoryIndexForOwner({
      indexId: req.params.indexId,
      ownerId: req.auth.ownerId,
    });
    return res.status(200).json({ success: true, data: result });
  } catch (error) {
    return next(error);
  }
}

export async function cancelIndexingJobController(req, res, next) {
  try {
    const result = await cancelRepositoryIndexingJob(req.params.jobId, req.auth.ownerId);
    const state = await getIndexingJobBroadcastState(req.params.jobId);
    if (state?.status === 'cancelled') {
      await publishJobEvent(req.params.jobId, 'index-cancelled');
    }
    return res.status(202).json({ success: true, data: result });
  } catch (error) {
    return next(error);
  }
}
