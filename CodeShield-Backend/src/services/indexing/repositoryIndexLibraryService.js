import { pool, withTransaction } from '../../config/database.js';
import { AppError } from '../../utils/AppError.js';

export async function listRepositoryIndexesForOwner(ownerId) {
  const result = await pool.query(
    `SELECT ri.id AS index_id, ri.repository_id,
            repository.github_owner, repository.repository_name, repository.github_url,
            ri.commit_sha, ri.status, ri.total_files, ri.indexed_files,
            ri.skipped_files, ri.total_chunks, ri.created_at, ri.completed_at,
            index_job.progress, index_job.current_stage, index_job.error_code,
            library_entry.created_at AS added_at,
            chat_count.value AS chat_count
       FROM repository_index_access library_entry
       JOIN repository_indexes ri ON ri.id = library_entry.repository_index_id
       JOIN repositories repository ON repository.id = ri.repository_id
       LEFT JOIN indexing_jobs index_job ON index_job.repository_index_id = ri.id
       CROSS JOIN LATERAL (
         SELECT count(*)::integer AS value
           FROM chat_sessions session
          WHERE session.repository_index_id = ri.id
            AND session.owner_id = library_entry.owner_id
       ) chat_count
      WHERE library_entry.owner_id = $1
      ORDER BY ri.created_at DESC, ri.id
      LIMIT 100`,
    [ownerId],
  );
  return result.rows;
}

/** Remove one user's library entry; retain the shared snapshot while anyone else uses it. */
export async function deleteRepositoryIndexForOwner({ indexId, ownerId }) {
  return withTransaction(async (client) => {
    const selected = await client.query(
      `SELECT library_entry.repository_id, ri.status
         FROM repository_index_access library_entry
         JOIN repository_indexes ri ON ri.id = library_entry.repository_index_id
        WHERE library_entry.repository_index_id = $1
          AND library_entry.owner_id = $2
        FOR UPDATE OF library_entry, ri`,
      [indexId, ownerId],
    );
    if (!selected.rowCount) {
      throw new AppError('The requested repository index was not found in your library.', 404, 'RESOURCE_NOT_FOUND');
    }

    const { repository_id: repositoryId, status } = selected.rows[0];
    if (['queued', 'discovering', 'chunking', 'embedding'].includes(status)) {
      throw new AppError('Wait for indexing to finish before deleting this index.', 409, 'INDEXING_IN_PROGRESS');
    }
    const job = await client.query(
      'SELECT status FROM indexing_jobs WHERE repository_index_id = $1 FOR UPDATE',
      [indexId],
    );
    if (job.rows[0] && ['queued', 'active'].includes(job.rows[0].status)) {
      throw new AppError('Wait for indexing to finish before deleting this index.', 409, 'INDEXING_IN_PROGRESS');
    }

    await client.query(
      `DELETE FROM repository_index_access
        WHERE repository_index_id = $1 AND owner_id = $2`,
      [indexId, ownerId],
    );
    const remaining = await client.query(
      'SELECT count(*)::integer AS count FROM repository_index_access WHERE repository_index_id = $1',
      [indexId],
    );
    const indexDeleted = Number(remaining.rows[0].count) === 0;

    if (indexDeleted) {
      await client.query(
        `UPDATE repositories repository
            SET active_index_id = (
              SELECT candidate.id
                FROM repository_indexes candidate
                JOIN repository_index_access candidate_access
                  ON candidate_access.repository_index_id = candidate.id
               WHERE candidate.repository_id = repository.id
                 AND candidate.id <> $2
                 AND candidate.status = 'ready'
               ORDER BY candidate.completed_at DESC NULLS LAST, candidate.created_at DESC
               LIMIT 1
            )
          WHERE repository.id = $1 AND repository.active_index_id = $2`,
        [repositoryId, indexId],
      );
      await client.query(
        'DELETE FROM repository_indexes WHERE id = $1 AND repository_id = $2',
        [indexId, repositoryId],
      );
    }

    return { deleted: true, indexDeleted };
  });
}
