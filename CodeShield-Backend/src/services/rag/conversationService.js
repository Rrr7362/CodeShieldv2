import { pool } from '../../config/database.js';
import { findAccessibleChatSession } from '../../repositories/repositoryStore.js';
import { AppError } from '../../utils/AppError.js';
import { toTrustedCitation } from './citationService.js';

export async function createChatSession({ repositoryId, indexId, ownerId }) {
  const result = await pool.query(
    `INSERT INTO chat_sessions (owner_id, repository_id, repository_index_id)
     SELECT $1, repository.id, ri.id
       FROM repositories repository
       JOIN repository_access access ON access.repository_id = repository.id AND access.owner_id = $1
       JOIN repository_indexes ri
         ON ri.id = COALESCE($3::uuid, repository.active_index_id)
        AND ri.repository_id = repository.id AND ri.status = 'ready'
       JOIN repository_index_access index_access
         ON index_access.repository_index_id = ri.id
        AND index_access.owner_id = $1
      WHERE repository.id = $2
     RETURNING id, repository_id, repository_index_id, title, created_at, updated_at`,
    [ownerId, repositoryId, indexId || null],
  );
  if (result.rowCount !== 1) throw new AppError('An accessible, ready repository index is required to start a chat.', 409, 'REPOSITORY_NOT_INDEXED');
  return result.rows[0];
}

export async function listChatSessions({ ownerId, repositoryId, limit = 50 }) {
  const result = await pool.query(
    `SELECT session.id, session.repository_id, session.repository_index_id,
            session.title, session.created_at, session.updated_at,
            repository.github_owner, repository.repository_name,
            ri.commit_sha, ri.status AS index_status
       FROM chat_sessions session
       JOIN repositories repository ON repository.id = session.repository_id
       JOIN repository_access access ON access.repository_id = repository.id AND access.owner_id = $1
       JOIN repository_indexes ri ON ri.id = session.repository_index_id
      WHERE session.owner_id = $1 AND ($2::uuid IS NULL OR session.repository_id = $2)
      ORDER BY session.updated_at DESC, session.id
      LIMIT $3`,
    [ownerId, repositoryId || null, limit],
  );
  return result.rows;
}

export async function getChatSession(chatSessionId, ownerId) {
  const access = await findAccessibleChatSession(chatSessionId, ownerId);
  if (!access) throw new AppError('The requested chat session was not found.', 404, 'RESOURCE_NOT_FOUND');
  const result = await pool.query(
    `SELECT session.id, session.owner_id, session.repository_id, session.repository_index_id,
            session.title, repository.github_owner, repository.repository_name,
            repository.github_url, ri.commit_sha, ri.status AS index_status,
            ri.embedding_model, ri.embedding_dimensions, ri.embedding_input_version
       FROM chat_sessions session
       JOIN repositories repository ON repository.id = session.repository_id
       JOIN repository_indexes ri ON ri.id = session.repository_index_id
      WHERE session.id = $1 AND session.owner_id = $2`,
    [chatSessionId, ownerId],
  );
  return result.rows[0] || null;
}

export async function renameChatSession({ chatSessionId, ownerId, title }) {
  const result = await pool.query(
    `UPDATE chat_sessions session
        SET title = $3, updated_at = now()
       FROM repository_access access
      WHERE session.id = $1 AND session.owner_id = $2
        AND access.repository_id = session.repository_id AND access.owner_id = $2
      RETURNING session.id, session.title, session.updated_at`,
    [chatSessionId, ownerId, title],
  );
  if (result.rowCount !== 1) throw new AppError('The requested chat session was not found.', 404, 'RESOURCE_NOT_FOUND');
  return result.rows[0];
}

export async function deleteChatSession({ chatSessionId, ownerId }) {
  const result = await pool.query(
    `DELETE FROM chat_sessions session
      WHERE session.id = $1 AND session.owner_id = $2
        AND EXISTS (
          SELECT 1 FROM repository_access access
           WHERE access.repository_id = session.repository_id AND access.owner_id = $2
        )
      RETURNING session.id`,
    [chatSessionId, ownerId],
  );
  if (!result.rowCount) throw new AppError('The requested chat session was not found.', 404, 'RESOURCE_NOT_FOUND');
  return { deleted: true };
}

export async function createChatMessage({ chatSessionId, role, content = '', status = 'complete' }) {
  const result = await pool.query(
    `INSERT INTO chat_messages (chat_session_id, role, content, status)
     VALUES ($1, $2, $3, $4) RETURNING id, role, content, status, created_at`,
    [chatSessionId, role, content, status],
  );
  return result.rows[0];
}

export async function failAssistantMessage({ messageId, chatSessionId, partialContent }) {
  await pool.query(
    `UPDATE chat_messages SET content = $3, status = 'failed'
      WHERE id = $1 AND chat_session_id = $2 AND role = 'assistant' AND status = 'streaming'`,
    [messageId, chatSessionId, partialContent || ''],
  );
}

export async function getRecentConversationHistory(chatSessionId, limit = 10) {
  const result = await pool.query(
    `SELECT role, content FROM chat_messages
      WHERE chat_session_id = $1 AND status = 'complete'
      ORDER BY created_at DESC, id DESC LIMIT $2`,
    [chatSessionId, limit],
  );
  return result.rows.reverse();
}

export async function getChatMessages({ chatSessionId, ownerId, limit = 100 }) {
  const session = await getChatSession(chatSessionId, ownerId);
  const result = await pool.query(
    `SELECT id, role, content, status, token_usage, response_time_ms, created_at
       FROM chat_messages WHERE chat_session_id = $1
      ORDER BY created_at, id LIMIT $2`,
    [chatSessionId, limit],
  );
  const messageIds = result.rows.map((message) => message.id);
  const citations = messageIds.length ? await pool.query(
    `SELECT citation.message_id, citation.citation_number,
            chunk.id AS chunk_id, chunk.symbol_name, chunk.class_name,
            chunk.start_line, chunk.end_line, file.file_path, ri.commit_sha
       FROM message_citations citation
       JOIN code_chunks chunk ON chunk.id = citation.code_chunk_id
       JOIN repository_files file ON file.id = chunk.repository_file_id
       JOIN repository_indexes ri ON ri.id = citation.repository_index_id
      WHERE citation.message_id = ANY($1::uuid[])
      ORDER BY citation.citation_number`,
    [messageIds],
  ) : { rows: [] };
  const byMessage = new Map();
  for (const citation of citations.rows) {
    const list = byMessage.get(citation.message_id) || [];
    list.push(toTrustedCitation({
      citationId: `S${citation.citation_number}`,
      chunkId: citation.chunk_id,
      filePath: citation.file_path,
      symbolName: citation.symbol_name,
      startLine: citation.start_line,
      endLine: citation.end_line,
      commitSha: citation.commit_sha,
    }, session.github_url));
    byMessage.set(citation.message_id, list);
  }
  return result.rows.map((message) => ({ ...message, citations: byMessage.get(message.id) || [] }));
}

export async function getRepositoryChunk({ repositoryId, chunkId, ownerId, indexId }) {
  const result = await pool.query(
    `SELECT chunk.id, chunk.content, chunk.symbol_name, chunk.class_name,
            chunk.start_line, chunk.end_line, file.file_path, file.language,
            ri.commit_sha, repository.github_url
       FROM repositories repository
       JOIN repository_access access ON access.repository_id = repository.id AND access.owner_id = $3
       JOIN repository_indexes ri ON ri.repository_id = repository.id
       JOIN repository_index_access index_access
         ON index_access.repository_index_id = ri.id AND index_access.owner_id = $3
       JOIN code_chunks chunk ON chunk.repository_index_id = ri.id
       JOIN repository_files file ON file.id = chunk.repository_file_id
      WHERE repository.id = $1 AND chunk.id = $2 AND ($4::uuid IS NULL OR ri.id = $4::uuid)
        AND ri.status = 'ready'`,
    [repositoryId, chunkId, ownerId, indexId || null],
  );
  if (!result.rowCount) throw new AppError('The requested source chunk was not found.', 404, 'RESOURCE_NOT_FOUND');
  return result.rows[0];
}
