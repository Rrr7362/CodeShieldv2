-- Track which guest/user has an index in their personal repository library.
CREATE TABLE repository_index_access (
  repository_index_id uuid NOT NULL,
  repository_id uuid NOT NULL,
  owner_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (repository_index_id, owner_id),
  CONSTRAINT repository_index_access_index_fk
    FOREIGN KEY (repository_index_id, repository_id)
    REFERENCES repository_indexes(id, repository_id) ON DELETE CASCADE,
  CONSTRAINT repository_index_access_repository_owner_fk
    FOREIGN KEY (repository_id, owner_id)
    REFERENCES repository_access(repository_id, owner_id) ON DELETE CASCADE
);

CREATE INDEX repository_index_access_owner_created_idx
  ON repository_index_access(owner_id, created_at DESC);

-- Keep current users' completed jobs and existing chats in their own libraries.
INSERT INTO repository_index_access (repository_index_id, repository_id, owner_id)
SELECT ri.id, ri.repository_id, indexing_job.requested_by
  FROM indexing_jobs indexing_job
  JOIN repository_indexes ri ON ri.id = indexing_job.repository_index_id
  JOIN repository_access access
    ON access.repository_id = ri.repository_id
   AND access.owner_id = indexing_job.requested_by
UNION
SELECT session.repository_index_id, session.repository_id, session.owner_id
  FROM chat_sessions session
  JOIN repository_access access
    ON access.repository_id = session.repository_id
   AND access.owner_id = session.owner_id
ON CONFLICT (repository_index_id, owner_id) DO NOTHING;

-- A user's chat history follows their personal index membership.
ALTER TABLE chat_sessions
  ADD CONSTRAINT chat_sessions_repository_index_access_fk
  FOREIGN KEY (repository_index_id, owner_id)
  REFERENCES repository_index_access(repository_index_id, owner_id)
  ON DELETE CASCADE;
