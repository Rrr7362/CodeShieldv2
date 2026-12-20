-- Raw text is kept only for the immutable commit snapshot so Phase 5 can
-- chunk it without requesting the same GitHub blobs again.
ALTER TABLE repository_files
  ADD COLUMN IF NOT EXISTS content text;

ALTER TABLE repository_indexes
  ADD COLUMN IF NOT EXISTS eligible_files integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS failed_files integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS is_partial boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS partial_reason text;

ALTER TABLE repository_indexes
  ADD CONSTRAINT repository_indexes_eligible_files_nonnegative CHECK (eligible_files >= 0),
  ADD CONSTRAINT repository_indexes_failed_files_nonnegative CHECK (failed_files >= 0);
