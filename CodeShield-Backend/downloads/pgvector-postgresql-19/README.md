# PostgreSQL 19 pgvector package

- Package: `vector.v1.0.0-pg19.zip`
- Source: [andreiramani/pgvector_pgsql_windows release 1.0.0](https://github.com/andreiramani/pgvector_pgsql_windows/releases/tag/1.0.0)
- Target: PostgreSQL 19, Windows x64
- SHA-256: `6A6DF94DB813E7F72F651B1D47C66C73A8C65065A481E43CA81AD26075D773A7`
- Trust: community-built and unsigned; it is not an official pgvector Windows binary.

The release archive is unpacked into `extracted/`. To install, stop the `postgresql-x64-19` Windows service, copy the archive's `include`, `lib`, and `share` contents into `C:\Program Files\PostgreSQL\19`, then start the service. In each database that needs vectors, run `CREATE EXTENSION vector;` as a database administrator. Verify with `SELECT extname, extversion FROM pg_extension WHERE extname = 'vector';`.
