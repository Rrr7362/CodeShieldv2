import { pool, withTransaction } from '../../config/database.js';
import { ragConfig } from '../../config/ragConfig.js';
import { chunkRepositoryFile } from '../rag/chunkingService.js';

/** Convert the immutable downloaded file snapshot into bounded code_chunks rows. */
export async function chunkRepositoryIndex({ indexId, onProgress = async () => {} }) {
  const snapshot = await pool.query(
    `SELECT ri.commit_sha, rf.id AS file_id, rf.file_path, rf.language, rf.content
       FROM repository_indexes ri
       JOIN repository_files rf ON rf.repository_index_id = ri.id
      WHERE ri.id = $1 AND rf.content IS NOT NULL
      ORDER BY rf.file_path`,
    [indexId],
  );
  const files = snapshot.rows;
  let completedFiles = 0;
  let totalChunks = 0;
  let completedSize = 0;
  const totalSize = files.reduce((sum, file) => sum + Buffer.byteLength(file.content, 'utf8'), 0);

  for (const file of files) {
    const chunks = chunkRepositoryFile({
      content: file.content,
      filePath: file.file_path,
      language: file.language,
      commitSha: file.commit_sha,
    });
    if (totalChunks + chunks.length > ragConfig.maxRepositoryChunks) {
      throw Object.assign(new Error('The repository exceeds the configured chunk limit.'), { code: 'REPOSITORY_CHUNK_LIMIT', retryable: false });
    }

    await withTransaction(async (client) => {
      await client.query('DELETE FROM code_chunks WHERE repository_file_id = $1 AND repository_index_id = $2', [file.file_id, indexId]);
      for (let offset = 0; offset < chunks.length; offset += 100) {
        const batch = chunks.slice(offset, offset + 100);
        const values = [];
        const rows = batch.map((chunk, index) => {
          const base = index * 11;
          values.push(file.file_id, indexId, index + offset, chunk.chunkType, chunk.symbolName,
            chunk.className, chunk.startLine, chunk.endLine, chunk.content, chunk.contentHash, chunk.tokenCount);
          return `(${Array.from({ length: 11 }, (_, field) => `$${base + field + 1}`).join(', ')})`;
        });
        await client.query(
          `INSERT INTO code_chunks
             (repository_file_id, repository_index_id, chunk_index, chunk_type, symbol_name,
              class_name, start_line, end_line, content, content_hash, token_count)
           VALUES ${rows.join(', ')}
           ON CONFLICT (repository_file_id, chunk_index) DO UPDATE SET
             chunk_type = EXCLUDED.chunk_type,
             symbol_name = EXCLUDED.symbol_name,
             class_name = EXCLUDED.class_name,
             start_line = EXCLUDED.start_line,
             end_line = EXCLUDED.end_line,
             content = EXCLUDED.content,
             content_hash = EXCLUDED.content_hash,
             token_count = EXCLUDED.token_count,
             embedding = NULL`,
          values,
        );
      }
      await client.query(
        `UPDATE repository_files SET indexing_status = 'chunked'
          WHERE id = $1 AND repository_index_id = $2`,
        [file.file_id, indexId],
      );
    });

    completedFiles += 1;
    totalChunks += chunks.length;
    completedSize += Buffer.byteLength(file.content, 'utf8');
    if (completedFiles === files.length || completedFiles % Math.max(1, Math.floor(files.length / 100)) === 0) {
      await onProgress({
        percent: 90 + Math.floor((completedSize / Math.max(totalSize, 1)) * 2),
        stage: 'chunking-files',
        completedFiles,
        totalFiles: files.length,
        totalChunks,
      });
    }
  }

  await pool.query(
    `UPDATE repository_indexes
        SET status = 'embedding', total_chunks = $2
      WHERE id = $1 AND status <> 'ready'`,
    [indexId, totalChunks],
  );
  await onProgress({ percent: 92, stage: 'chunking-completed', completedFiles, totalFiles: files.length, totalChunks });
  return { status: 'embedding', chunkedFiles: completedFiles, totalChunks };
}
