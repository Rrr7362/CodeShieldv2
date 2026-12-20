-- Persist enough delivery state to safely retry Redis submission after an
-- API crash between committing a job in PostgreSQL and adding it to BullMQ.
ALTER TABLE indexing_jobs
  ADD COLUMN IF NOT EXISTS dispatched_at timestamptz,
  ADD COLUMN IF NOT EXISTS cancel_requested_at timestamptz,
  ADD COLUMN IF NOT EXISTS queue_generation integer NOT NULL DEFAULT 1;

CREATE INDEX IF NOT EXISTS indexing_jobs_outbox_pending_idx
  ON indexing_jobs(created_at)
  WHERE status = 'queued' AND dispatched_at IS NULL AND cancel_requested_at IS NULL;
