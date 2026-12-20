import pg from 'pg';
import { ragConfig } from './ragConfig.js';

const { Pool } = pg;

export const pool = new Pool({
  connectionString: process.env.DATABASE_URL || 'postgres://codeshield:replace_with_local_password@127.0.0.1:5432/codeshield',
  max: ragConfig.databasePoolMax,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 2_000,
  allowExitOnIdle: false,
});

// Idle client errors do not belong to a specific query, so record only their
// PostgreSQL code and keep the pool available for later connections.
pool.on('error', (error) => {
  console.error(`[database] Idle client error: ${error.code || 'unknown'}`);
});

export async function checkDatabaseReadiness() {
  try {
    const result = await pool.query(`
      SELECT EXISTS (
        SELECT 1 FROM pg_extension WHERE extname = 'vector'
      ) AS vector_extension_available
    `);

    return {
      available: true,
      vectorExtensionAvailable: result.rows[0].vector_extension_available,
    };
  } catch (error) {
    return {
      available: false,
      vectorExtensionAvailable: false,
      errorCode: error.code || 'DATABASE_UNAVAILABLE',
    };
  }
}

/** Execute a callback in a transaction and always return its client to the pool. */
export async function withTransaction(callback) {
  const client = await pool.connect();

  try {
    await client.query('BEGIN');
    const result = await callback(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackError) {
      console.error(`[database] Rollback failed: ${rollbackError.code || 'unknown'}`);
    }
    throw error;
  } finally {
    client.release();
  }
}

export async function closeDatabase() {
  await pool.end();
}
