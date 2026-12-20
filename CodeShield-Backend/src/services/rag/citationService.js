import { pool, withTransaction } from '../../config/database.js';
import { AppError } from '../../utils/AppError.js';

export function validateCitationReferences(answer, sources) {
  const sourceById = new Map(sources.map((source) => [source.citationId, source]));
  const references = [...new Set(String(answer).match(/\[S\d+\]/g) || [])];
  const valid = references.filter((reference) => sourceById.has(reference.slice(1, -1)));
  const sanitized = String(answer).replace(/\[S\d+\]/g, (reference) => (valid.includes(reference) ? reference : ''))
    .replace(/[ \t]+\n/g, '\n').trim();
  return { answer: sanitized, citations: valid.map((reference) => sourceById.get(reference.slice(1, -1))) };
}

function buildGithubUrl(repositoryUrl, commitSha, filePath, startLine, endLine) {
  const base = new URL(repositoryUrl);
  if (base.hostname !== 'github.com' || !/^[a-f\d]{40,64}$/i.test(commitSha || '')) return null;
  const encodedPath = filePath.split('/').map(encodeURIComponent).join('/');
  return `${base.origin}${base.pathname.replace(/\/$/, '')}/blob/${commitSha}/${encodedPath}#L${startLine}-L${endLine}`;
}

export function toTrustedCitation(source, repositoryUrl) {
  return {
    citationId: source.citationId,
    chunkId: source.chunkId,
    filePath: source.filePath,
    symbolName: source.symbolName,
    startLine: source.startLine,
    endLine: source.endLine,
    githubUrl: buildGithubUrl(repositoryUrl, source.commitSha, source.filePath, source.startLine, source.endLine),
  };
}

export async function persistCitations({ messageId, chatSessionId, repositoryIndexId, citations, client = pool }) {
  for (const citation of citations) {
    const number = Number(String(citation.citationId).replace(/^S/, ''));
    await client.query(
      `INSERT INTO message_citations
         (message_id, chat_session_id, repository_index_id, code_chunk_id, citation_number)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (message_id, code_chunk_id) DO NOTHING`,
      [messageId, chatSessionId, repositoryIndexId, citation.chunkId, number],
    );
  }
}

export async function completeAssistantMessage({ messageId, chatSessionId, content, tokenUsage, responseTimeMs, citations, repositoryIndexId }) {
  return withTransaction(async (client) => {
    const result = await client.query(
      `UPDATE chat_messages
          SET content = $3, status = 'complete', token_usage = $4::jsonb, response_time_ms = $5
        WHERE id = $1 AND chat_session_id = $2 AND role = 'assistant' AND status = 'streaming'
        RETURNING id`,
      [messageId, chatSessionId, content, JSON.stringify(tokenUsage || {}), responseTimeMs],
    );
    if (result.rowCount !== 1) throw new AppError('The assistant response could not be finalized.', 409, 'CHAT_MESSAGE_STATE_CHANGED');
    await persistCitations({ messageId, chatSessionId, repositoryIndexId, citations, client });
    await client.query('UPDATE chat_sessions SET updated_at = now() WHERE id = $1', [chatSessionId]);
  });
}
