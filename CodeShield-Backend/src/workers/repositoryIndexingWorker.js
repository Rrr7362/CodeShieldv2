import { UnrecoverableError, Worker } from 'bullmq';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ragConfig } from '../config/ragConfig.js';
import { closeDatabase, pool } from '../config/database.js';
import { createBullMQRedisConnection, closeRedis } from '../config/redis.js';
import {
  REPOSITORY_INDEXING_QUEUE,
  closeRepositoryIndexingQueue,
} from '../queues/repositoryIndexingQueue.js';
import {
  isIndexingCancellationRequested,
  markIndexingJobCancelled,
  markIndexingJobFailed,
  setIndexingJobActive,
  updateIndexingProgress,
} from '../services/indexing/indexingProgressService.js';
import { dispatchPendingIndexingJobs, startIndexingOutboxReconciler } from '../services/indexing/indexingJobService.js';
import { isRetryableIndexingError, normalizeIndexingError } from '../services/indexing/retryPolicy.js';
import { ingestRepositoryIndex } from '../services/indexing/repositoryIngestionService.js';
import { chunkRepositoryIndex } from '../services/indexing/repositoryChunkingService.js';
import { embedRepositoryIndex } from '../services/indexing/repositoryEmbeddingService.js';

async function processJob(job) {
  if (job.name === 'queue-check') {
    await job.updateProgress({ percent: 50, stage: 'queue-check' });
    return { result: 'ok', jobId: job.id };
  }
  if (job.name !== 'index-repository') {
    throw Object.assign(new Error('Unknown indexing job type.'), { code: 'UNKNOWN_JOB_TYPE', retryable: false });
  }

  const { jobId } = job.data;
  await setIndexingJobActive(jobId, job.attemptsMade + 1);
  if (await isIndexingCancellationRequested(jobId)) {
    await markIndexingJobCancelled(jobId);
    return { cancelled: true };
  }

  const onProgress = async (progress) => {
    if (await isIndexingCancellationRequested(jobId)) {
      throw Object.assign(new Error('Indexing was cancelled.'), { code: 'INDEXING_CANCELLED', retryable: false });
    }
    await updateIndexingProgress(jobId, progress);
    await job.updateProgress(progress);
  };
  const indexState = await pool.query('SELECT status FROM repository_indexes WHERE id = $1 AND repository_id = $2', [job.data.indexId, job.data.repositoryId]);
  if (indexState.rowCount !== 1) {
    throw Object.assign(new Error('The requested repository index no longer exists.'), { code: 'INDEX_NOT_FOUND', retryable: false });
  }
  if (indexState.rows[0].status === 'ready') return { status: 'ready', alreadyReady: true };

  let ingestion = null;
  let chunking = null;
  if (!['chunking', 'embedding'].includes(indexState.rows[0].status)) {
    ingestion = await ingestRepositoryIndex({
      jobId,
      repositoryId: job.data.repositoryId,
      indexId: job.data.indexId,
      requestedBy: job.data.requestedBy,
      onProgress,
    });
  }
  if (indexState.rows[0].status !== 'embedding') {
    chunking = await chunkRepositoryIndex({ indexId: job.data.indexId, onProgress });
  }
  const embedding = await embedRepositoryIndex({
    jobId,
    indexId: job.data.indexId,
    repositoryId: job.data.repositoryId,
    requestedBy: job.data.requestedBy,
    onProgress,
  });
  return { ...ingestion, ...chunking, ...embedding };
}

export function createRepositoryIndexingWorker({ connection = createBullMQRedisConnection(), concurrency = ragConfig.indexingWorkerConcurrency } = {}) {
  const worker = new Worker(REPOSITORY_INDEXING_QUEUE, async (job) => {
    try {
      return await processJob(job);
    } catch (error) {
      const retryable = isRetryableIndexingError(error);
      const finalAttempt = job.attemptsMade + 1 >= (job.opts.attempts || 1);
      if (job.data?.jobId && (!retryable || finalAttempt)) {
        const normalized = normalizeIndexingError(error);
        await markIndexingJobFailed(job.data.jobId, normalized.code);
      }
      if (retryable && !finalAttempt) throw error;
      const unrecoverable = new UnrecoverableError(error.message);
      unrecoverable.code = error.code || 'INDEXING_FAILED';
      throw unrecoverable;
    }
  }, {
    connection,
    concurrency,
    maxStalledCount: 1,
    stalledInterval: 30_000,
  });

  worker.on('failed', async (job, error) => {
    if (!job?.data?.jobId) return;
    const finalAttempt = job.attemptsMade >= (job.opts.attempts || 1);
    if (finalAttempt || !isRetryableIndexingError(error)) {
      const normalized = normalizeIndexingError(error);
      await markIndexingJobFailed(job.data.jobId, normalized.code).catch((failure) => {
        console.error(`[worker] Could not persist failure state: ${failure.code || 'DATABASE_ERROR'}`);
      });
    }
  });

  worker.on('error', (error) => {
    console.error(`[worker] Queue connection error: ${error.code || 'unknown'}`);
  });

  return worker;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const worker = createRepositoryIndexingWorker();
  const stopReconciler = startIndexingOutboxReconciler();
  dispatchPendingIndexingJobs().catch((error) => {
    console.error(`[worker] Initial outbox scan deferred: ${error.code || 'QUEUE_ERROR'}`);
  });
  console.log(`[worker] Listening on ${REPOSITORY_INDEXING_QUEUE} (concurrency ${ragConfig.indexingWorkerConcurrency})`);

  let shuttingDown = false;
  async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[worker] ${signal} received; waiting for active jobs`);
    stopReconciler();
    await worker.close();
    await Promise.all([closeRepositoryIndexingQueue(), closeDatabase(), closeRedis()]);
    process.exitCode = 0;
  }
  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));
}
