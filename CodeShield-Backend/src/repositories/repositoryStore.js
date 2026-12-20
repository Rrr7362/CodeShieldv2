import { pool, withTransaction } from '../config/database.js';

export async function findAccessibleRepository(repositoryId, ownerId, queryable = pool) {
  const result = await queryable.query(
    `SELECT r.id, r.github_repository_id, r.github_owner, r.repository_name,
            r.github_url, r.default_branch, r.active_index_id,
            a.access_role, a.owner_id AS access_owner_id
       FROM repositories r
       JOIN repository_access a ON a.repository_id = r.id
      WHERE r.id = $1 AND a.owner_id = $2`,
    [repositoryId, ownerId],
  );
  return result.rows[0] || null;
}

export async function listAccessibleRepositories(ownerId, queryable = pool) {
  const result = await queryable.query(
    `SELECT r.id, r.github_owner, r.repository_name, r.github_url,
            r.default_branch, r.active_index_id, a.access_role,
            r.created_at, r.updated_at
       FROM repositories r
       JOIN repository_access a ON a.repository_id = r.id
      WHERE a.owner_id = $1
      ORDER BY r.updated_at DESC, r.id`,
    [ownerId],
  );
  return result.rows;
}

export async function findAccessibleIndex(indexId, ownerId, queryable = pool) {
  const result = await queryable.query(
    `SELECT i.id, i.repository_id, i.commit_sha, i.status,
            i.embedding_model, i.embedding_dimensions, a.access_role
       FROM repository_indexes i
       JOIN repository_access a ON a.repository_id = i.repository_id
      WHERE i.id = $1 AND a.owner_id = $2`,
    [indexId, ownerId],
  );
  return result.rows[0] || null;
}

export async function findAccessibleIndexingJob(jobId, ownerId, queryable = pool) {
  const result = await queryable.query(
    `SELECT j.id, j.repository_id, j.repository_index_id, j.status,
            j.progress, j.current_stage, a.access_role
       FROM indexing_jobs j
       JOIN repository_access a ON a.repository_id = j.repository_id
      WHERE j.id = $1 AND a.owner_id = $2`,
    [jobId, ownerId],
  );
  return result.rows[0] || null;
}

export async function findAccessibleChatSession(chatSessionId, ownerId, queryable = pool) {
  const result = await queryable.query(
    `SELECT s.id, s.repository_id, s.repository_index_id, s.title, a.access_role
       FROM chat_sessions s
       JOIN repository_access a ON a.repository_id = s.repository_id
      WHERE s.id = $1 AND s.owner_id = $2 AND a.owner_id = $2`,
    [chatSessionId, ownerId],
  );
  return result.rows[0] || null;
}

export async function findAccessibleCitation(citationId, ownerId, queryable = pool) {
  const result = await queryable.query(
    `SELECT c.id, c.message_id, c.code_chunk_id, c.repository_index_id,
            s.repository_id, s.id AS chat_session_id
       FROM message_citations c
       JOIN chat_messages m ON m.id = c.message_id
       JOIN chat_sessions s ON s.id = m.chat_session_id
       JOIN repository_access a ON a.repository_id = s.repository_id
      WHERE c.id = $1 AND s.owner_id = $2 AND a.owner_id = $2`,
    [citationId, ownerId],
  );
  return result.rows[0] || null;
}

/** Add a collaborator only when the grantor currently has owner access. */
export async function grantRepositoryAccess({ repositoryId, grantedBy, targetOwnerId, role }) {
  if (!['editor', 'viewer'].includes(role) || grantedBy === targetOwnerId) return false;

  return withTransaction(async (client) => {
    const ownerResult = await client.query(
      `SELECT 1 FROM repository_access
        WHERE repository_id = $1 AND owner_id = $2 AND access_role = 'owner'
        FOR UPDATE`,
      [repositoryId, grantedBy],
    );
    if (ownerResult.rowCount === 0) return false;

    await client.query(
      `INSERT INTO repository_access (repository_id, owner_id, access_role, granted_by)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (repository_id, owner_id)
       DO UPDATE SET access_role = EXCLUDED.access_role, granted_by = EXCLUDED.granted_by`,
      [repositoryId, targetOwnerId, role, grantedBy],
    );
    return true;
  });
}
