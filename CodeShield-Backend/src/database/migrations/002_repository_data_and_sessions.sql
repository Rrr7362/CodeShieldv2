CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  display_name text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE guest_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash bytea NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  CONSTRAINT guest_sessions_token_hash_size CHECK (octet_length(token_hash) = 32),
  CONSTRAINT guest_sessions_expiry_after_creation CHECK (expires_at > created_at)
);

CREATE INDEX guest_sessions_owner_idx ON guest_sessions(owner_id);
CREATE INDEX guest_sessions_expiry_idx ON guest_sessions(expires_at) WHERE revoked_at IS NULL;

CREATE TABLE repositories (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  github_repository_id bigint NOT NULL UNIQUE,
  github_owner text NOT NULL,
  repository_name text NOT NULL,
  github_url text NOT NULL UNIQUE,
  default_branch text,
  active_index_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT repositories_github_id_positive CHECK (github_repository_id > 0),
  CONSTRAINT repositories_name_nonempty CHECK (length(repository_name) > 0),
  CONSTRAINT repositories_owner_nonempty CHECK (length(github_owner) > 0),
  UNIQUE (id, github_repository_id)
);

CREATE TABLE repository_access (
  repository_id uuid NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  owner_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  access_role text NOT NULL CHECK (access_role IN ('owner', 'editor', 'viewer')),
  granted_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (repository_id, owner_id)
);

CREATE UNIQUE INDEX repository_access_single_owner_idx
  ON repository_access(repository_id) WHERE access_role = 'owner';
CREATE INDEX repository_access_owner_idx ON repository_access(owner_id, repository_id);

CREATE TABLE repository_indexes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  repository_id uuid NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  commit_sha text NOT NULL,
  tree_sha text,
  status text NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'discovering', 'chunking', 'embedding', 'ready', 'failed', 'cancelled')),
  embedding_model text NOT NULL,
  embedding_dimensions integer NOT NULL CHECK (embedding_dimensions BETWEEN 1 AND 2000),
  chunking_version text NOT NULL,
  indexing_configuration_hash char(64) NOT NULL
    CHECK (indexing_configuration_hash ~ '^[0-9a-f]{64}$'),
  total_files integer NOT NULL DEFAULT 0 CHECK (total_files >= 0),
  indexed_files integer NOT NULL DEFAULT 0 CHECK (indexed_files >= 0),
  skipped_files integer NOT NULL DEFAULT 0 CHECK (skipped_files >= 0),
  total_chunks integer NOT NULL DEFAULT 0 CHECK (total_chunks >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  CONSTRAINT repository_indexes_completed_status CHECK (
    (status = 'ready' AND completed_at IS NOT NULL) OR status <> 'ready'
  ),
  UNIQUE (id, repository_id),
  UNIQUE (
    repository_id,
    commit_sha,
    embedding_model,
    embedding_dimensions,
    chunking_version,
    indexing_configuration_hash
  )
);

CREATE INDEX repository_indexes_repository_created_idx
  ON repository_indexes(repository_id, created_at DESC);
CREATE INDEX repository_indexes_status_idx ON repository_indexes(status, created_at);

ALTER TABLE repositories
  ADD CONSTRAINT repositories_active_index_same_repository_fk
  FOREIGN KEY (active_index_id, id)
  REFERENCES repository_indexes(id, repository_id)
  DEFERRABLE INITIALLY DEFERRED;

CREATE TABLE repository_files (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  repository_index_id uuid NOT NULL REFERENCES repository_indexes(id) ON DELETE CASCADE,
  file_path text NOT NULL,
  file_extension text,
  language text,
  blob_sha text,
  content_hash char(64) CHECK (content_hash IS NULL OR content_hash ~ '^[0-9a-f]{64}$'),
  file_size bigint NOT NULL DEFAULT 0 CHECK (file_size >= 0),
  indexing_status text NOT NULL DEFAULT 'pending'
    CHECK (indexing_status IN ('pending', 'downloaded', 'chunked', 'embedded', 'skipped', 'failed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT repository_files_path_nonempty CHECK (length(file_path) > 0),
  UNIQUE (repository_index_id, file_path),
  UNIQUE (id, repository_index_id)
);

CREATE INDEX repository_files_index_status_idx
  ON repository_files(repository_index_id, indexing_status);

CREATE TABLE code_chunks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  repository_file_id uuid NOT NULL,
  repository_index_id uuid NOT NULL,
  chunk_index integer NOT NULL CHECK (chunk_index >= 0),
  chunk_type text NOT NULL DEFAULT 'text',
  symbol_name text,
  class_name text,
  start_line integer NOT NULL CHECK (start_line > 0),
  end_line integer NOT NULL CHECK (end_line >= start_line),
  content text NOT NULL CHECK (length(content) > 0),
  content_hash char(64) NOT NULL CHECK (content_hash ~ '^[0-9a-f]{64}$'),
  token_count integer NOT NULL DEFAULT 0 CHECK (token_count >= 0),
  embedding vector,
  search_vector tsvector GENERATED ALWAYS AS (
    to_tsvector('simple', coalesce(symbol_name, '') || ' ' || coalesce(class_name, '') || ' ' || content)
  ) STORED,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT code_chunks_file_snapshot_fk
    FOREIGN KEY (repository_file_id, repository_index_id)
    REFERENCES repository_files(id, repository_index_id) ON DELETE CASCADE,
  CONSTRAINT code_chunks_vector_dimension CHECK (
    embedding IS NULL OR vector_dims(embedding) BETWEEN 1 AND 2000
  ),
  UNIQUE (repository_file_id, chunk_index),
  UNIQUE (id, repository_index_id)
);

CREATE INDEX code_chunks_index_file_idx ON code_chunks(repository_index_id, repository_file_id);
CREATE INDEX code_chunks_search_vector_idx ON code_chunks USING gin(search_vector);
CREATE INDEX code_chunks_symbol_idx ON code_chunks(symbol_name) WHERE symbol_name IS NOT NULL;

CREATE FUNCTION validate_code_chunk_embedding_dimensions() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  expected_dimensions integer;
BEGIN
  IF NEW.embedding IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT embedding_dimensions INTO expected_dimensions
  FROM repository_indexes
  WHERE id = NEW.repository_index_id;

  IF expected_dimensions IS NULL OR vector_dims(NEW.embedding) <> expected_dimensions THEN
    RAISE EXCEPTION 'Embedding dimensions do not match repository index %', NEW.repository_index_id
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER code_chunks_validate_embedding_dimensions
  BEFORE INSERT OR UPDATE OF embedding, repository_index_id ON code_chunks
  FOR EACH ROW EXECUTE FUNCTION validate_code_chunk_embedding_dimensions();

CREATE TABLE indexing_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  repository_index_id uuid NOT NULL,
  repository_id uuid NOT NULL,
  requested_by uuid NOT NULL,
  queue_job_id text UNIQUE,
  status text NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'active', 'completed', 'failed', 'cancelled')),
  progress smallint NOT NULL DEFAULT 0 CHECK (progress BETWEEN 0 AND 100),
  current_stage text,
  error_code text,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  started_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT indexing_jobs_index_repository_fk
    FOREIGN KEY (repository_index_id, repository_id)
    REFERENCES repository_indexes(id, repository_id) ON DELETE CASCADE,
  CONSTRAINT indexing_jobs_requester_access_fk
    FOREIGN KEY (repository_id, requested_by)
    REFERENCES repository_access(repository_id, owner_id) ON DELETE CASCADE,
  UNIQUE (repository_index_id)
);

CREATE INDEX indexing_jobs_status_created_idx ON indexing_jobs(status, created_at);
CREATE INDEX indexing_jobs_repository_created_idx ON indexing_jobs(repository_id, created_at DESC);

CREATE TABLE chat_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL,
  repository_id uuid NOT NULL,
  repository_index_id uuid NOT NULL,
  title text NOT NULL DEFAULT 'New conversation',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chat_sessions_repository_access_fk
    FOREIGN KEY (repository_id, owner_id)
    REFERENCES repository_access(repository_id, owner_id) ON DELETE CASCADE,
  CONSTRAINT chat_sessions_index_repository_fk
    FOREIGN KEY (repository_index_id, repository_id)
    REFERENCES repository_indexes(id, repository_id) ON DELETE RESTRICT,
  UNIQUE (id, repository_index_id)
);

CREATE INDEX chat_sessions_owner_updated_idx ON chat_sessions(owner_id, updated_at DESC);
CREATE INDEX chat_sessions_repository_updated_idx ON chat_sessions(repository_id, updated_at DESC);

CREATE TABLE chat_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  chat_session_id uuid NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('user', 'assistant')),
  content text NOT NULL,
  status text NOT NULL DEFAULT 'complete'
    CHECK (status IN ('streaming', 'complete', 'failed')),
  token_usage jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(token_usage) = 'object'),
  response_time_ms integer CHECK (response_time_ms IS NULL OR response_time_ms >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, chat_session_id)
);

CREATE INDEX chat_messages_session_created_idx ON chat_messages(chat_session_id, created_at);

CREATE TABLE message_citations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  message_id uuid NOT NULL,
  chat_session_id uuid NOT NULL,
  repository_index_id uuid NOT NULL,
  code_chunk_id uuid NOT NULL,
  citation_number smallint NOT NULL CHECK (citation_number > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT citations_message_session_fk
    FOREIGN KEY (message_id, chat_session_id)
    REFERENCES chat_messages(id, chat_session_id) ON DELETE CASCADE,
  CONSTRAINT citations_session_index_fk
    FOREIGN KEY (chat_session_id, repository_index_id)
    REFERENCES chat_sessions(id, repository_index_id) ON DELETE CASCADE,
  CONSTRAINT citations_chunk_index_fk
    FOREIGN KEY (code_chunk_id, repository_index_id)
    REFERENCES code_chunks(id, repository_index_id) ON DELETE RESTRICT,
  UNIQUE (message_id, citation_number),
  UNIQUE (message_id, code_chunk_id)
);

CREATE INDEX message_citations_chunk_idx ON message_citations(code_chunk_id);

-- An active snapshot can only point at a completed index for the same repository.
CREATE FUNCTION validate_active_repository_index() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  target_status text;
BEGIN
  IF NEW.active_index_id IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT status INTO target_status
  FROM repository_indexes
  WHERE id = NEW.active_index_id AND repository_id = NEW.id;

  IF target_status IS DISTINCT FROM 'ready' THEN
    RAISE EXCEPTION 'The active repository index must be ready and belong to the repository'
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER repositories_validate_active_index
  BEFORE INSERT OR UPDATE OF active_index_id ON repositories
  FOR EACH ROW EXECUTE FUNCTION validate_active_repository_index();

-- Once published, snapshot identity and contents cannot be edited in place.
CREATE FUNCTION prevent_ready_index_metadata_update() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status = 'ready' THEN
    RAISE EXCEPTION 'A ready repository snapshot is immutable; create a new index version'
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER repository_indexes_preserve_ready_snapshot
  BEFORE UPDATE ON repository_indexes
  FOR EACH ROW EXECUTE FUNCTION prevent_ready_index_metadata_update();
