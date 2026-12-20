import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { pool } from '../config/database.js';

const migrationsDirectory = fileURLToPath(new URL('./migrations/', import.meta.url));

async function runMigrations() {
  const client = await pool.connect();
  let lockAcquired = false;

  try {
    // Keep one session-level advisory lock for the full run so two API
    // processes cannot apply the same migration at the same time.
    await client.query('SELECT pg_advisory_lock($1, $2)', [1_179_405, 1]);
    lockAcquired = true;

    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        name text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `);

    const migrationNames = (await readdir(migrationsDirectory))
      .filter((name) => name.endsWith('.sql'))
      .sort();

    for (const name of migrationNames) {
      const { rowCount } = await client.query(
        'SELECT 1 FROM schema_migrations WHERE name = $1',
        [name],
      );
      if (rowCount > 0) {
        console.log(`[database] Already applied ${name}`);
        continue;
      }

      const sql = await readFile(path.join(migrationsDirectory, name), 'utf8');
      try {
        await client.query('BEGIN');
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [name]);
        await client.query('COMMIT');
        console.log(`[database] Applied ${name}`);
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
      }
    }
  } finally {
    if (lockAcquired) {
      await client.query('SELECT pg_advisory_unlock($1, $2)', [1_179_405, 1]).catch(() => {});
    }
    client.release();
  }
}

try {
  await runMigrations();
} catch (error) {
  console.error(`[database] Migration failed (${error.code || 'UNKNOWN'}): ${error.message}`);
  process.exitCode = 1;
} finally {
  await pool.end();
}
