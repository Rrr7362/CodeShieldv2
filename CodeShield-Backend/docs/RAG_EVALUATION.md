# Retrieval evaluation

`tests/evaluation/retrieval-cases.json` contains 30 repository questions and the source paths expected to support each answer. It is a repeatable retrieval quality set, not a claim that production quality has already been measured. Review the retrieved snippets against each question before accepting a run.

## Run it locally

Start PostgreSQL, Redis, the API, and the indexing worker. Apply migrations and set `RAG_ENABLED=true`. Set `EVAL_REPOSITORY_URL` in the backend shell to a public GitHub repository containing the CodeShield source tree, then run:

```powershell
$env:EVAL_REPOSITORY_URL = "https://github.com/your-account/your-codeshield-repo"
npm run evaluate:retrieval
```

The runner creates a guest session, indexes the chosen immutable repository snapshot, sends each query through hybrid search, and prints:

- **Hit rate at 8**: fraction of queries with at least one expected source path in the first eight results.
- **Mean reciprocal rank at 8**: average inverse rank of the first expected path; a miss contributes zero.
- **Expected path recall at 8**: fraction of listed expected paths found in the first eight results, averaged per query.

The runner makes a Gemini query-embedding request for each uncached query. It has not been run against live PostgreSQL, Redis, or Gemini credentials in this workspace. Record the chosen commit SHA, date, model/config, and the output metrics in review notes when you run it. Inspect misses manually and adjust expected paths only when code evidence supports the change.

## Unit and integration checks

Run the backend suite with `npm test`. The suite covers authorization middleware, repository ingestion and retry behavior, chunking, embedding validation and resume behavior, semantic and keyword retrieval primitives, RRF fusion, context bounds, citation sanitization, and API route behavior. Database migrations and full retrieval evaluation require local PostgreSQL with pgvector; indexing/chat additionally require Redis, a running worker, and a Gemini API key.
