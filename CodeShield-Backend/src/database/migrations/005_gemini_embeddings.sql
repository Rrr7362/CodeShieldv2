ALTER TABLE repository_indexes
  ADD COLUMN embedding_input_version text NOT NULL DEFAULT 'code-retrieval-v1',
  ADD COLUMN embedding_tokens bigint,
  ADD COLUMN embedding_usage_reported_chunks integer NOT NULL DEFAULT 0,
  ADD COLUMN embedding_requests integer NOT NULL DEFAULT 0,
  ADD COLUMN embedding_cache_hits integer NOT NULL DEFAULT 0;

ALTER TABLE repository_indexes
  ADD CONSTRAINT repository_indexes_embedding_usage_nonnegative CHECK (
    (embedding_tokens IS NULL OR embedding_tokens >= 0)
    AND embedding_usage_reported_chunks >= 0
    AND embedding_requests >= 0
    AND embedding_cache_hits >= 0
  );

-- Keep code_chunks.embedding dimensionless so snapshots can use either
-- configured embedding size (768 or 1536). The current semantic retriever uses
-- an exact filtered scan for recall and disables index scans; an HNSW index
-- on this dimensionless column would be unused and pgvector rejects it.
