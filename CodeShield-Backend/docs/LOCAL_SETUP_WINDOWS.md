# Run CodeShield locally on Windows

The application runs directly on Windows: Vite for the frontend, Node.js for the API and worker, PostgreSQL with pgvector for repository data, and Memurai for Redis-compatible queue/cache support. Docker is not used in this local setup.

## 1. PostgreSQL 19 and pgvector

This computer has PostgreSQL 19 installed at `C:\Program Files\PostgreSQL\19`. The PostgreSQL 19 x64 pgvector 1.0.0 community package is downloaded under `CodeShield-Backend\downloads\pgvector-postgresql-19` and installed into that PostgreSQL directory. The PostgreSQL service was restarted after installation. No Visual Studio Build Tools are needed for this prebuilt package. It is an unsigned, unofficial third-party binary; package source and SHA-256 are recorded in that folder's `README.md`.

For another computer, install the official PostgreSQL 19 Windows server first, then use a pgvector package that specifically matches PostgreSQL 19 x64. Alternatively, build pgvector from the upstream source using Visual Studio C++ Build Tools. Never copy a DLL built for another PostgreSQL major version.

Open SQL Shell (psql) as the `postgres` administrator. Create the local application role and database using a strong development password. Enable pgvector in the CodeShield database as the administrator; the app's normal database role cannot install this untrusted extension itself:

```sql
CREATE ROLE codeshield WITH LOGIN PASSWORD 'replace_with_local_password';
CREATE DATABASE codeshield OWNER codeshield;
\connect codeshield
CREATE EXTENSION vector;
```

## 2. Install and start Redis-compatible service

For a beginner on Windows, install Memurai Developer and start its Windows service on port `6379`. Check that it responds to `PING` with `PONG`. Memurai Developer stops after 10 days of continuous uptime; restart the service when that happens. Redis in WSL2 is another option, but needs Linux service setup. BullMQ expects Redis `maxmemory-policy` to be `noeviction`.

## 3. Configure the backend

From `CodeShield-Backend`, copy `.env.example` to `.env` if needed. Set these values:

- `DATABASE_URL` with the password for the `codeshield` database role.
- `REDIS_URL=redis://127.0.0.1:6379`.
- `GITHUB_TOKEN` and `GEMINI_API_KEY` with your own credentials.
- `SESSION_SECRET` to a random secret from this command:

```powershell
node -e "console.log(require('node:crypto').randomBytes(48).toString('base64url'))"
```

Keep `RAG_ENABLED=false` until both local services are installed and running. Then set it to `true`. Example:

```env
DATABASE_URL=postgres://codeshield:your_local_password@127.0.0.1:5432/codeshield
REDIS_URL=redis://127.0.0.1:6379
SESSION_SECRET=paste_the_generated_secret_here
RAG_ENABLED=true
```

URL-encode reserved characters in the PostgreSQL password inside `DATABASE_URL`.

## 4. Start the application

After installing npm dependencies and applying the database migrations, run the API and frontend together from the `codev2` folder:

```powershell
node .\run-local.mjs
```

The launcher prints both server logs in the current terminal. It starts the indexing worker too when `RAG_ENABLED=true`; press Ctrl+C to stop its processes. Open `http://localhost:5173`. Visit `http://localhost:3000/health/ready` for the API health check. The original **Security scan** tab remains available. **Repository chat** requires a working PostgreSQL login, pgvector enabled in the CodeShield database, Redis, and `RAG_ENABLED=true`.

For first-time setup, from `CodeShield-Backend` run `npm install` and `npm run db:migrate`; from `CodeShield-Frontend` run `npm install`. PostgreSQL administrator setup must enable pgvector in the `codeshield` database before migrations.

## Local API notes

API requests use the guest-session cookie set by `POST /api/session/guest`. Repository indexing is started with `POST /api/repositories/index` and `{ "repositoryUrl": "https://github.com/owner/repo" }`. Progress is available at `GET /api/repositories/:repositoryId/status`. Search is available at `POST /api/repositories/:repositoryId/search` with a `query` and optional `mode` (`semantic`, `keyword`, or `hybrid`). Chat routes are under `/api/chat/sessions`; messages stream as server-sent events. Only public GitHub repositories are supported currently.

## Troubleshooting

- `ECONNREFUSED` means PostgreSQL or Redis is stopped, or its address is incorrect.
- `extension "vector" is not available` means pgvector is missing from the PostgreSQL server version in use.
- `password authentication failed` means `DATABASE_URL` does not match the PostgreSQL role password.
- `RAG_DISABLED` means `RAG_ENABLED=true` is missing or the API/worker needs restarting.
- `SESSION_SECRET` must be set for guest sessions.
- `GEMINI_API_KEY_MISSING` means the key is missing; embeddings and chat require it.
- If Vite's production build reports `spawn EPERM` in a restricted Windows shell, run `npm run build` from a regular PowerShell terminal. `npm run lint` checks the source in the meantime.
