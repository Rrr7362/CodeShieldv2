import { createHash } from 'node:crypto';
import { ragConfig } from '../../config/ragConfig.js';
import { pool, withTransaction } from '../../config/database.js';
import { getRepositoryIndexingQueue } from '../../queues/repositoryIndexingQueue.js';
import { AppError } from '../../utils/AppError.js';

const CHUNKING_VERSION = 'code-chunk-v1';
const INGESTION_VERSION = 'repository-ingestion-v1';
const OUTBOX_BATCH_SIZE = 20;

function getIndexingConfigurationHash() {
  const configuration = {
    target: ragConfig.chunkTargetTokens,
    max: ragConfig.chunkMaxTokens,
    overlap: ragConfig.chunkOverlapTokens,
    maxFiles: ragConfig.maxRepositoryFiles,
    maxFileBytes: ragConfig.maxFileBytes,
    maxRepositoryBytes: ragConfig.maxRepositoryBytes,
    dimensions: ragConfig.embeddingDimensions,
    model: ragConfig.embeddingModel,
    embeddingInputVersion: ragConfig.embeddingInputVersion,
    chunkingVersion: CHUNKING_VERSION,
    ingestionVersion: INGESTION_VERSION,
  };
  return createHash('sha256').update(JSON.stringify(configuration)).digest('hex');
}

export function deterministicQueueJobId(jobId, generation = 1) {
  return `${jobId}-${generation}`;
}

/** Persist the authoritative job first; Redis delivery is recoverable from the outbox. */
export async function requestRepositoryIndex({ repositoryId, requestedBy, commitSha, treeSha }) {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(commitSha || '')) {
    throw new AppError('A full Git commit SHA is required.', 400, 'INVALID_COMMIT_SHA');
  }

  const result = await withTransaction(async (client) => {
    const access = await client.query(
      `SELECT a.access_role
         FROM repositories r
         JOIN repository_access a ON a.repository_id = r.id
        WHERE r.id = $1 AND a.owner_id = $2
        FOR SHARE OF r, a`,
      [repositoryId, requestedBy],
    );
    if (access.rowCount === 0) {
      throw new AppError('The requested repository was not found.', 404, 'RESOURCE_NOT_FOUND');
    }
    if (!['owner', 'editor'].includes(access.rows[0].access_role)) {
      throw new AppError('You do not have permission to index this repository.', 403, 'ACCESS_DENIED');
    }

    // Serialize the small admission-control section so concurrent requests
    // cannot all pass the pending-job limit at once.
    await client.query('SELECT pg_advisory_xact_lock($1, $2)', [1_179_405, 2]);

    const configHash = getIndexingConfigurationHash();
    let index = await client.query(
      `INSERT INTO repository_indexes
         (repository_id, commit_sha, tree_sha, status, embedding_model, embedding_dimensions,
          embedding_input_version, chunking_version, indexing_configuration_hash)
       VALUES ($1, $2, $3, 'queued', $4, $5, $6, $7, $8)
       ON CONFLICT (repository_id, commit_sha, embedding_model, embedding_dimensions,
                    chunking_version, indexing_configuration_hash) DO NOTHING
       RETURNING id, status`,
      [repositoryId, commitSha.toLowerCase(), treeSha || null, ragConfig.embeddingModel,
        ragConfig.embeddingDimensions, ragConfig.embeddingInputVersion, CHUNKING_VERSION, configHash],
    );
    if (index.rowCount === 0) {
      index = await client.query(
        `SELECT id, status, tree_sha FROM repository_indexes
          WHERE repository_id = $1 AND commit_sha = $2 AND embedding_model = $3
            AND embedding_dimensions = $4 AND chunking_version = $5
            AND indexing_configuration_hash = $6
          FOR UPDATE`,
        [repositoryId, commitSha.toLowerCase(), ragConfig.embeddingModel, ragConfig.embeddingDimensions,
          CHUNKING_VERSION, configHash],
      );
      if (index.rows[0] && !index.rows[0].tree_sha && treeSha && index.rows[0].status !== 'ready') {
        await client.query('UPDATE repository_indexes SET tree_sha = $2 WHERE id = $1', [index.rows[0].id, treeSha]);
      }
    }
    const indexRecord = index.rows[0];
    await client.query(
      `INSERT INTO repository_index_access (repository_index_id, repository_id, owner_id)
       VALUES ($1, $2, $3)
       ON CONFLICT (repository_index_id, owner_id) DO NOTHING`,
      [indexRecord.id, repositoryId, requestedBy],
    );
    if (indexRecord.status === 'ready') {
      return { repositoryId, indexId: indexRecord.id, jobId: null, status: 'ready', reused: true };
    }

    let job = await client.query(
      'SELECT id, status, error_code FROM indexing_jobs WHERE repository_index_id = $1 FOR UPDATE',
      [indexRecord.id],
    );
    if (job.rowCount > 0 && !['failed', 'cancelled'].includes(job.rows[0].status)) {
      return {
        repositoryId,
        indexId: indexRecord.id,
        jobId: job.rows[0].id,
        status: job.rows[0].status,
        reused: true,
      };
    }

    const pending = await client.query(
      `SELECT count(*)::integer AS count FROM indexing_jobs WHERE status IN ('queued', 'active')`,
    );
    if (pending.rows[0].count >= ragConfig.maxPendingIndexingJobs) {
      throw new AppError('The indexing queue is busy. Try again later.', 503, 'INDEX_QUEUE_FULL');
    }

    let retryIndexStatus = 'queued';
    if (job.rowCount > 0) {
      // A failed embedding job already has a complete chunk snapshot. Preserve
      // those rows and resume only chunks without vectors instead of re-ingesting
      // and deleting the vectors that succeeded before the provider rate limit.
      const chunkState = await client.query(
        `SELECT i.total_chunks,
                count(c.id)::integer AS stored_chunks
           FROM repository_indexes i
           LEFT JOIN code_chunks c ON c.repository_index_id = i.id
          WHERE i.id = $1
          GROUP BY i.id`,
        [indexRecord.id],
      );
      const { total_chunks: totalChunks, stored_chunks: storedChunks } = chunkState.rows[0];
      if (Number(totalChunks) > 0 && Number(storedChunks) === Number(totalChunks)) {
        retryIndexStatus = 'embedding';
      }
      job = await client.query(
        `UPDATE indexing_jobs
            SET status = 'queued', progress = 0, current_stage = 'queued', error_code = NULL,
                attempts = 0, started_at = NULL, completed_at = NULL, queue_job_id = NULL,
                dispatched_at = NULL, cancel_requested_at = NULL, queue_generation = queue_generation + 1,
                requested_by = $2
          WHERE repository_index_id = $1 AND status IN ('failed', 'cancelled')
          RETURNING id, status`,
        [indexRecord.id, requestedBy],
      );
    } else {
      job = await client.query(
        `INSERT INTO indexing_jobs (repository_index_id, repository_id, requested_by)
         VALUES ($1, $2, $3)
         RETURNING id, status`,
        [indexRecord.id, repositoryId, requestedBy],
      );
    }
    if (['failed', 'cancelled'].includes(indexRecord.status)) {
      await client.query(
        `UPDATE repository_indexes SET status = $2 WHERE id = $1 AND status <> 'ready'`,
        [indexRecord.id, retryIndexStatus],
      );
    }
    return {
      repositoryId,
      indexId: indexRecord.id,
      jobId: job.rows[0]?.id || null,
      status: job.rows[0]?.status || 'queued',
      reused: job.rows[0]?.status !== 'queued',
    };
  });

  if (result.jobId) {
    // The persistent outbox remains pending if Redis is unavailable. The API
    // and worker reconciliation loops will retry the same deterministic ID.
    await dispatchPendingIndexingJobs().catch((error) => {
      console.error(`[indexing] Queue delivery deferred: ${error.code || 'REDIS_UNAVAILABLE'}`);
    });
  }
  return result;
}

export async function dispatchPendingIndexingJobs() {
  const result = await pool.query(
    `SELECT id, repository_id, repository_index_id, requested_by, queue_generation
       FROM indexing_jobs
      WHERE status = 'queued' AND dispatched_at IS NULL AND cancel_requested_at IS NULL
      ORDER BY created_at
      LIMIT $1`,
    [OUTBOX_BATCH_SIZE],
  );
  if (result.rowCount === 0) return 0;

  const queue = getRepositoryIndexingQueue();
  let dispatched = 0;
  for (const job of result.rows) {
    const queueJobId = deterministicQueueJobId(job.id, job.queue_generation);
    const reserved = await pool.query(
      `UPDATE indexing_jobs SET queue_job_id = $2
        WHERE id = $1 AND status = 'queued' AND dispatched_at IS NULL`,
      [job.id, queueJobId],
    );
    if (reserved.rowCount === 0) continue;
    await queue.add('index-repository', {
      jobId: job.id,
      repositoryId: job.repository_id,
      indexId: job.repository_index_id,
      requestedBy: job.requested_by,
    }, {
      jobId: queueJobId,
      attempts: 5,
      backoff: { type: 'exponential', delay: 1_000 },
    });
    await pool.query(
      `UPDATE indexing_jobs SET dispatched_at = now()
        WHERE id = $1 AND status = 'queued' AND cancel_requested_at IS NULL`,
      [job.id],
    );
    dispatched += 1;
  }
  return dispatched;
}

export async function getRepositoryIndexingStatus(repositoryId, requestedBy) {
  const result = await pool.query(
    `SELECT i.id AS index_id, i.commit_sha, i.status AS index_status,
            j.id AS job_id, j.status, j.progress, j.current_stage, j.error_code,
            j.attempts, j.created_at, j.started_at, j.completed_at
       FROM repository_indexes i
       JOIN repository_index_access index_access
         ON index_access.repository_index_id = i.id AND index_access.owner_id = $2
       LEFT JOIN indexing_jobs j ON j.repository_index_id = i.id
      WHERE i.repository_id = $1
      ORDER BY i.created_at DESC LIMIT 1`,
    [repositoryId, requestedBy],
  );
  return result.rows[0] || null;
}

export async function getIndexingJobBroadcastState(jobId) {
  const result = await pool.query(
    `SELECT j.id AS job_id, j.repository_id, j.repository_index_id AS index_id,
            j.status, j.progress, j.current_stage, j.error_code, i.status AS index_status
       FROM indexing_jobs j
       JOIN repository_indexes i ON i.id = j.repository_index_id
      WHERE j.id = $1`,
    [jobId],
  );
  return result.rows[0] || null;
}

export async function cancelRepositoryIndexingJob(jobId, requestedBy) {
  const cancellation = await withTransaction(async (client) => {
    const result = await client.query(
      `SELECT j.id, j.repository_index_id, j.queue_job_id, j.status, a.access_role
         FROM indexing_jobs j
         JOIN repository_access a ON a.repository_id = j.repository_id
        WHERE j.id = $1 AND a.owner_id = $2
        FOR UPDATE OF j`,
      [jobId, requestedBy],
    );
    const job = result.rows[0];
    if (!job) throw new AppError('The requested job was not found.', 404, 'RESOURCE_NOT_FOUND');
    if (!['owner', 'editor'].includes(job.access_role)) {
      throw new AppError('You do not have permission to cancel this job.', 403, 'ACCESS_DENIED');
    }
    if (!['queued', 'active'].includes(job.status)) {
      throw new AppError('Only queued or active jobs can be cancelled.', 409, 'JOB_NOT_CANCELLABLE');
    }
    await client.query(
      `UPDATE indexing_jobs SET cancel_requested_at = COALESCE(cancel_requested_at, now()) WHERE id = $1`,
      [jobId],
    );
    return job;
  });

  if (cancellation.status === 'queued' && cancellation.queue_job_id) {
    const queue = getRepositoryIndexingQueue();
    const job = await queue.getJob(cancellation.queue_job_id);
    const removedOrMissing = !job || await job.remove().then(() => true).catch(() => false);
    if (removedOrMissing) {
      await pool.query(
        `UPDATE indexing_jobs SET status = 'cancelled', current_stage = 'cancelled',
                error_code = 'CANCELLED', completed_at = now()
          WHERE id = $1 AND status = 'queued'`,
        [jobId],
      );
      await pool.query(
        `UPDATE repository_indexes i SET status = 'cancelled'
          FROM indexing_jobs j WHERE j.id = $1 AND i.id = j.repository_index_id AND i.status <> 'ready'`,
        [jobId],
      );
    }
  } else if (cancellation.status === 'queued') {
    await pool.query(
      `UPDATE indexing_jobs SET status = 'cancelled', current_stage = 'cancelled',
              error_code = 'CANCELLED', completed_at = now()
        WHERE id = $1 AND status = 'queued' AND dispatched_at IS NULL`,
      [jobId],
    );
    await pool.query(
      `UPDATE repository_indexes i SET status = 'cancelled'
        FROM indexing_jobs j WHERE j.id = $1 AND i.id = j.repository_index_id AND i.status <> 'ready'`,
      [jobId],
    );
  }
  return { jobId, status: 'cancellation_requested' };
}

export function startIndexingOutboxReconciler({ intervalMs = 5_000 } = {}) {
  const timer = setInterval(() => {
    dispatchPendingIndexingJobs().catch((error) => {
      console.error(`[indexing] Outbox retry deferred: ${error.code || 'QUEUE_ERROR'}`);
    });
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}

