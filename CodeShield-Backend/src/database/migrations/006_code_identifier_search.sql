DROP INDEX code_chunks_search_vector_idx;
ALTER TABLE code_chunks DROP COLUMN search_vector;

CREATE FUNCTION normalize_code_identifiers(source text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE
AS $$
  SELECT regexp_replace(
           regexp_replace(
             regexp_replace(coalesce(source, ''), '([a-z0-9])([A-Z])', '\1 \2', 'g'),
             '([A-Z])([A-Z][a-z])', '\1 \2', 'g'
           ),
           '[_./-]+', ' ', 'g'
         )
$$;

ALTER TABLE code_chunks
  ADD COLUMN search_vector tsvector GENERATED ALWAYS AS (
    to_tsvector(
      'english',
      coalesce(symbol_name, '') || ' ' || normalize_code_identifiers(symbol_name) || ' ' ||
      coalesce(class_name, '') || ' ' || normalize_code_identifiers(class_name) || ' ' ||
      content || ' ' || normalize_code_identifiers(content)
    )
  ) STORED;

CREATE INDEX code_chunks_search_vector_idx ON code_chunks USING gin(search_vector);
