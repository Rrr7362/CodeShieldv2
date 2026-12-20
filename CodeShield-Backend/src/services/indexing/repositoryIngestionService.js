import { createHash } from 'node:crypto';
import { getFileBytes, getRepoMetadata, getRepositoryTreeForIndexing, getBranchSnapshot } from '../githubService.js';
import { pool, withTransaction } from '../../config/database.js';
import { ragConfig } from '../../config/ragConfig.js';
import { parseGithubUrl } from '../../utils/urlParser.js';
import { AppError } from '../../utils/AppError.js';
import { classifyRepositoryFile, isUtf8TextFile } from '../../utils/repositoryFileFilter.js';
import { isRetryableIndexingError } from './retryPolicy.js';
import { requestRepositoryIndex } from './indexingJobService.js';

function validatePublicGitHubUrl(repositoryUrl) {
  const parsedRepository = parseGithubUrl(repositoryUrl);
  const parsed = new URL(repositoryUrl);
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port) {
    throw new AppError('Use a public HTTPS GitHub repository URL.', 400, 'INVALID_GITHUB_URL');
  }
  let owner;
  let repo;
  try {
    owner = decodeURIComponent(parsedRepository.owner);
    repo = decodeURIComponent(parsedRepository.repo);
  } catch {
    throw new AppError('The GitHub repository URL contains invalid path encoding.', 400, 'INVALID_GITHUB_URL');
  }
  if (!/^[a-z\d_.-]{1,39}$/i.test(owner) || !/^[a-z\d_.-]{1,100}$/i.test(repo)
      || owner === '.' || owner === '..' || repo === '.' || repo === '..') {
    throw new AppError('The GitHub repository URL contains an invalid owner or repository name.', 400, 'INVALID_GITHUB_URL');
  }
  return { owner, repo };
}

/** Resolve a public URL to a user-visible repository and a pinned commit/tree. */
export async function requestPublicRepositoryIndex({ repositoryUrl, requestedBy }) {
  const { owner, repo } = validatePublicGitHubUrl(repositoryUrl);
  const metadata = await getRepoMetadata(owner, repo);
  if (metadata.isPrivate) {
    throw new AppError('Private repositories are not supported yet.', 403, 'PRIVATE_REPOSITORIES_NOT_SUPPORTED');
  }
  if (!metadata.githubRepositoryId || !metadata.defaultBranch || !metadata.owner || !metadata.repositoryName) {
    throw new AppError('GitHub returned incomplete repository metadata.', 502, 'GITHUB_METADATA_INCOMPLETE');
  }

  const snapshot = await getBranchSnapshot(metadata.owner, metadata.repositoryName, metadata.defaultBranch);
  const githubUrl = `https://github.com/${metadata.owner}/${metadata.repositoryName}`;
  const repositoryId = await withTransaction(async (client) => {
    const githubId = String(metadata.githubRepositoryId);
    await client.query("SELECT pg_advisory_xact_lock(hashtext('codeshield:public-repo:' || $1))", [githubId]);
    const existing = await client.query(
      'SELECT id FROM repositories WHERE github_repository_id = $1 FOR UPDATE',
      [githubId],
    );
    let id;
    let accessRole = 'owner';
    if (existing.rowCount > 0) {
      id = existing.rows[0].id;
      await client.query(
        `UPDATE repositories
            SET github_owner = $2, repository_name = $3, github_url = $4,
                default_branch = $5, updated_at = now()
          WHERE id = $1`,
        [id, metadata.owner, metadata.repositoryName, githubUrl, metadata.defaultBranch],
      );
      const owner = await client.query(
        "SELECT 1 FROM repository_access WHERE repository_id = $1 AND access_role = 'owner' LIMIT 1",
        [id],
      );
      if (owner.rowCount > 0) accessRole = 'editor';
    } else {
      const created = await client.query(
        `INSERT INTO repositories
           (github_repository_id, github_owner, repository_name, github_url, default_branch)
         VALUES ($1, $2, $3, $4, $5) RETURNING id`,
        [githubId, metadata.owner, metadata.repositoryName, githubUrl, metadata.defaultBranch],
      );
      id = created.rows[0].id;
    }
    // Repository content is public. New users receive editor access to their
    // first request owns the repository record; later users get editor access.
    // Private repositories are rejected before this transaction and by workers.
    await client.query(
      `INSERT INTO repository_access (repository_id, owner_id, access_role)
       VALUES ($1, $2, $3) ON CONFLICT (repository_id, owner_id) DO NOTHING`,
      [id, requestedBy, accessRole],
    );
    return id;
  });

  const requested = await requestRepositoryIndex({
    repositoryId,
    requestedBy,
    commitSha: snapshot.commitSha,
    treeSha: snapshot.treeSha,
  });
  return { ...requested, githubUrl, commitSha: snapshot.commitSha };
}

function hashContent(content) {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

async function upsertRepositoryFile(indexId, file, values = {}) {
  await pool.query(
    `INSERT INTO repository_files
       (repository_index_id, file_path, file_extension, language, blob_sha,
        content_hash, file_size, indexing_status, content)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (repository_index_id, file_path) DO UPDATE
       SET file_extension = EXCLUDED.file_extension,
           language = EXCLUDED.language,
           blob_sha = EXCLUDED.blob_sha,
           content_hash = EXCLUDED.content_hash,
           file_size = EXCLUDED.file_size,
           indexing_status = EXCLUDED.indexing_status,
           content = EXCLUDED.content`,
    [indexId, file.path, file.extension || null, file.language || null, file.sha || null,
      values.contentHash || null, values.fileSize ?? file.size ?? 0,
      values.status || 'skipped', values.content ?? null],
  );
}

async function markSnapshotDiscovery(indexId, treeSha, { totalFiles, eligibleFiles, skippedFiles, partial, reason }) {
  await pool.query(
    `UPDATE repository_indexes
        SET tree_sha = $2, status = 'discovering', total_files = $3,
            eligible_files = $4, skipped_files = $5, indexed_files = 0,
            failed_files = 0, is_partial = $6, partial_reason = $7
      WHERE id = $1 AND status <> 'ready'`,
    [indexId, treeSha, totalFiles, eligibleFiles, skippedFiles, partial, reason],
  );
}

/**
 * Download one authorized public commit into repository_files. This routine
 * never executes source, follows repository URLs, or sends content to an AI.
 */
export async function ingestRepositoryIndex({
  jobId,
  repositoryId,
  indexId,
  requestedBy,
  onProgress = async () => {},
}) {
  const result = await pool.query(
    `SELECT r.github_repository_id, r.github_owner, r.repository_name,
            i.commit_sha, i.tree_sha, i.status AS index_status,
            a.access_role
       FROM repositories r
       JOIN repository_indexes i ON i.repository_id = r.id
       JOIN indexing_jobs j ON j.repository_index_id = i.id
       JOIN repository_access a ON a.repository_id = r.id AND a.owner_id = j.requested_by
      WHERE r.id = $1 AND i.id = $2 AND j.id = $3 AND j.requested_by = $4`,
    [repositoryId, indexId, jobId, requestedBy],
  );
  const snapshot = result.rows[0];
  if (!snapshot) throw new AppError('The indexing job no longer has repository access.', 403, 'ACCESS_DENIED');
  if (!['owner', 'editor'].includes(snapshot.access_role)) {
    throw new AppError('Repository indexing permission was revoked.', 403, 'ACCESS_DENIED');
  }
  if (snapshot.index_status === 'ready') return { status: 'ready', reused: true };

  const metadata = await getRepoMetadata(snapshot.github_owner, snapshot.repository_name);
  if (metadata.isPrivate || String(metadata.githubRepositoryId) !== String(snapshot.github_repository_id)) {
    throw new AppError('Repository visibility or identity changed before indexing.', 403, 'REPOSITORY_ACCESS_CHANGED');
  }
  if (!snapshot.commit_sha || !snapshot.tree_sha) {
    throw new AppError('The immutable commit and tree were not stored for this index.', 500, 'SNAPSHOT_NOT_PINNED');
  }

  await onProgress({ percent: 5, stage: 'repository-verified' });
  const treeResult = await getRepositoryTreeForIndexing(
    snapshot.github_owner,
    snapshot.repository_name,
    snapshot.tree_sha,
    { maxNodes: ragConfig.maxRepositoryFiles * 10 },
  );
  const blobs = treeResult.tree.filter((node) => node.type === 'blob' || node.type === 'commit');
  const eligible = [];
  let filteredSkipped = 0;
  for (const node of blobs) {
    const classification = classifyRepositoryFile(node);
    if (classification.eligible) eligible.push({ ...node, ...classification });
    else filteredSkipped += 1;
  }

  const candidates = eligible.slice(0, ragConfig.maxRepositoryFiles);
  const previous = await pool.query(
    `SELECT file_path, blob_sha, content, content_hash, file_size,
            indexing_status, file_extension, language
       FROM repository_files
      WHERE repository_index_id = (
        SELECT active_index_id FROM repositories WHERE id = $1
      ) AND indexing_status IN ('downloaded', 'chunked', 'embedded')`,
    [repositoryId],
  );
  const previousByPath = new Map(previous.rows.map((file) => [file.file_path, file]));
  const previousByBlob = new Map();
  for (const file of previous.rows) {
    if (file.blob_sha && file.content != null && !previousByBlob.has(file.blob_sha)) {
      previousByBlob.set(file.blob_sha, file);
    }
  }
  const nextPaths = new Set(candidates.map((file) => file.path));
  const fileChanges = {
    unchanged: 0,
    modified: 0,
    added: 0,
    deleted: [...previousByPath.keys()].filter((path) => !nextPaths.has(path)).length,
    renamed: 0,
    reusedContent: 0,
  };
  const reasons = new Set();
  if (treeResult.truncated) reasons.add('tree_entry_limit');
  if (eligible.length > candidates.length) reasons.add('repository_file_limit');
  let selectedBytes = 0;
  const downloadable = [];
  let limitSkipped = 0;
  let reusedFiles = 0;
  const renamedFromPaths = new Set();
  for (const file of candidates) {
    const size = Number(file.size);
    if (!Number.isSafeInteger(size) || size < 0) {
      limitSkipped += 1;
      reasons.add('file_size_unknown');
      continue;
    }
    if (size > ragConfig.maxFileBytes) {
      await upsertRepositoryFile(indexId, file, { status: 'skipped', fileSize: size });
      limitSkipped += 1;
      reasons.add('file_size_limit');
      continue;
    }
    if (selectedBytes + size > ragConfig.maxRepositoryBytes) {
      await upsertRepositoryFile(indexId, file, { status: 'skipped', fileSize: size });
      limitSkipped += 1;
      reasons.add('repository_byte_limit');
      continue;
    }
    selectedBytes += size;
    const priorPath = previousByPath.get(file.path);
    const priorContent = priorPath?.blob_sha === file.sha ? priorPath : previousByBlob.get(file.sha);
    if (priorPath?.blob_sha === file.sha) fileChanges.unchanged += 1;
    else if (priorPath) fileChanges.modified += 1;
    else if (priorContent) {
      fileChanges.renamed += 1;
      if (!nextPaths.has(priorContent.file_path)) renamedFromPaths.add(priorContent.file_path);
    } else fileChanges.added += 1;

    if (priorContent?.content != null && priorContent.content_hash) {
      await upsertRepositoryFile(indexId, file, {
        status: 'downloaded',
        content: priorContent.content,
        contentHash: priorContent.content_hash,
        fileSize: priorContent.file_size,
      });
      reusedFiles += 1;
      fileChanges.reusedContent += 1;
      continue;
    }
    downloadable.push({ ...file, size });
  }
  fileChanges.deleted = Math.max(0, fileChanges.deleted - renamedFromPaths.size);

  let skippedFiles = filteredSkipped + (eligible.length - candidates.length) + limitSkipped;
  const isPartial = () => reasons.size > 0;
  await markSnapshotDiscovery(indexId, snapshot.tree_sha, {
    totalFiles: blobs.length,
    eligibleFiles: eligible.length,
    skippedFiles,
    partial: isPartial(),
    reason: [...reasons].join(',') || null,
  });
  await onProgress({ percent: 15, stage: 'tree-filtered' });

  let completed = 0;
  let failedFiles = 0;
  let downloadedFiles = reusedFiles;
  const batchSize = ragConfig.downloadConcurrency;
  const progressEvery = Math.max(1, Math.floor(downloadable.length / 100));
  for (let offset = 0; offset < downloadable.length; offset += batchSize) {
    const batch = downloadable.slice(offset, offset + batchSize);
    const settled = await Promise.allSettled(batch.map(async (file) => {
      try {
        const bytes = await getFileBytes(snapshot.github_owner, snapshot.repository_name, file.sha, {
          maxBytes: ragConfig.maxFileBytes,
        });
        if (bytes.length > ragConfig.maxFileBytes) {
          await upsertRepositoryFile(indexId, file, { status: 'skipped', fileSize: bytes.length });
          return 'skipped';
        }
        if (!isUtf8TextFile(bytes)) {
          await upsertRepositoryFile(indexId, file, { status: 'skipped', fileSize: bytes.length });
          return 'skipped';
        }
        const content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        await upsertRepositoryFile(indexId, file, {
          status: 'downloaded',
          fileSize: bytes.length,
          content,
          contentHash: hashContent(content),
        });
        return 'downloaded';
      } catch (error) {
        if (isRetryableIndexingError(error)) throw error;
        if (error.code === 'GITHUB_BLOB_TOO_LARGE') {
          await upsertRepositoryFile(indexId, file, { status: 'skipped', fileSize: file.size });
          return 'skipped';
        }
        await upsertRepositoryFile(indexId, file, { status: 'failed', fileSize: file.size });
        return 'failed';
      }
    }));

    const retryableFailure = settled.find((entry) => entry.status === 'rejected'
      && isRetryableIndexingError(entry.reason));
    if (retryableFailure) throw retryableFailure.reason;
    const batchResults = settled.map((entry) => entry.status === 'fulfilled' ? entry.value : 'failed');

    for (const status of batchResults) {
      completed += 1;
      if (status === 'downloaded') downloadedFiles += 1;
      if (status === 'failed') {
        failedFiles += 1;
        reasons.add('file_download_failed');
      }
      if (status === 'skipped') {
        skippedFiles += 1;
        reasons.add('file_content_rejected');
      }
    }
    if (completed % progressEvery === 0 || completed === downloadable.length) {
      const percent = 15 + Math.floor((completed / Math.max(downloadable.length, 1)) * 75);
      await onProgress({ percent, stage: 'downloading-files', completedFiles: completed, totalFiles: downloadable.length });
    }
  }

  const finalReason = [...reasons].join(',') || null;
  await pool.query(
    `UPDATE repository_indexes
        SET status = 'chunking', total_files = $2, eligible_files = $3,
            indexed_files = $4, skipped_files = $5, failed_files = $6,
            is_partial = $7, partial_reason = $8
      WHERE id = $1 AND status <> 'ready'`,
    [indexId, blobs.length, eligible.length, downloadedFiles, skippedFiles, failedFiles,
      Boolean(finalReason), finalReason],
  );
  await onProgress({ percent: 90, stage: 'files-downloaded', completedFiles: completed, totalFiles: downloadable.length });

  return {
    status: 'chunking',
    commitSha: snapshot.commit_sha,
    treeSha: snapshot.tree_sha,
    totalFiles: blobs.length,
    eligibleFiles: eligible.length,
    downloadedFiles,
    skippedFiles,
    failedFiles,
    partial: Boolean(finalReason),
    partialReason: finalReason,
    recoveredTruncatedTree: treeResult.recoveredFromTruncation,
    fileChanges,
  };
}
