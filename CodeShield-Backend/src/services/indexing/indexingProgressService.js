import { pool } from '../../config/database.js';

export async function setIndexingJobActive(jobId, attempt) {
  await pool.query(
    `UPDATE indexing_jobs
        SET status = 'active', attempts = GREATEST(attempts, $2), progress = 0,
            started_at = COALESCE(started_at, now()),
            current_stage = CASE WHEN $2 > 1 THEN 'retrying' ELSE 'starting' END
      WHERE id = $1 AND status IN ('queued', 'active') AND cancel_requested_at IS NULL`,
    [jobId, attempt],
  );
}

export async function updateIndexingProgress(jobId, { percent, stage }) {
  const result = await pool.query(
    `UPDATE indexing_jobs
        SET progress = $2, current_stage = $3
      WHERE id = $1 AND status = 'active' AND cancel_requested_at IS NULL
      RETURNING repository_index_id`,
    [jobId, percent, stage],
  );
  return result.rows[0] || null;
}

export async function isIndexingCancellationRequested(jobId) {
  const result = await pool.query(
    `SELECT cancel_requested_at IS NOT NULL AS requested
       FROM indexing_jobs WHERE id = $1`,
    [jobId],
  );
  return result.rows[0]?.requested ?? true;
}

export async function markIndexingJobCompleted(jobId, stage = 'completed') {
  const result = await pool.query(
    `UPDATE indexing_jobs
        SET status = 'completed', progress = 100, current_stage = $2, completed_at = now()
      WHERE id = $1 AND status = 'active' AND cancel_requested_at IS NULL`,
    [jobId, stage],
  );
  return result.rowCount > 0;
}

export async function markIndexingJobFailed(jobId, errorCode) {
  await pool.query(
    `UPDATE indexing_jobs
        SET status = CASE WHEN cancel_requested_at IS NULL THEN 'failed' ELSE 'cancelled' END,
            error_code = CASE WHEN cancel_requested_at IS NULL THEN $2 ELSE 'CANCELLED' END,
            current_stage = CASE WHEN cancel_requested_at IS NULL THEN 'failed' ELSE 'cancelled' END,
            completed_at = now()
      WHERE id = $1 AND status IN ('queued', 'active')`,
    [jobId, errorCode],
  );
  await pool.query(
    `UPDATE repository_indexes i
        SET status = CASE WHEN j.status = 'cancelled' THEN 'cancelled' ELSE 'failed' END
       FROM indexing_jobs j
      WHERE j.id = $1 AND i.id = j.repository_index_id AND i.status <> 'ready'`,
    [jobId],
  );
}

export async function markIndexingJobCancelled(jobId) {
  await pool.query(
    `UPDATE indexing_jobs
        SET status = 'cancelled', current_stage = 'cancelled', error_code = 'CANCELLED', completed_at = now()
      WHERE id = $1 AND status IN ('queued', 'active')`,
    [jobId],
  );
  await pool.query(
    `UPDATE repository_indexes i SET status = 'cancelled'
       FROM indexing_jobs j
      WHERE j.id = $1 AND i.id = j.repository_index_id AND i.status <> 'ready'`,
    [jobId],
  );
}
