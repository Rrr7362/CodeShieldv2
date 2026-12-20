import { randomUUID } from 'node:crypto';
import { config } from '../config/index.js';
import { withTransaction, pool } from '../config/database.js';
import { AppError } from '../utils/AppError.js';
import { createSessionCredential, parseSessionCredential, sessionTokenHashMatches } from './sessionToken.js';

export const GUEST_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

function getSessionSecret() {
  const secret = config.ragConfig.sessionSecret;
  if (Buffer.byteLength(secret) < 32) {
    throw new AppError(
      'Guest sessions are not configured. Set SESSION_SECRET to at least 32 characters.',
      503,
      'SESSION_NOT_CONFIGURED',
    );
  }
  return secret;
}

export async function createGuestSession() {
  const secret = getSessionSecret();
  const ownerId = randomUUID();
  const sessionId = randomUUID();
  const expiresAt = new Date(Date.now() + GUEST_SESSION_TTL_MS);
  const credential = createSessionCredential(sessionId, secret);

  await withTransaction(async (client) => {
    await client.query('INSERT INTO users (id) VALUES ($1)', [ownerId]);
    await client.query(
      `INSERT INTO guest_sessions (id, owner_id, token_hash, expires_at)
       VALUES ($1, $2, $3, $4)`,
      [sessionId, ownerId, credential.tokenHash, expiresAt],
    );
  });

  return { ownerId, sessionId, expiresAt, cookieValue: credential.cookieValue };
}

export async function resolveGuestSession(cookieValue) {
  const parsed = parseSessionCredential(cookieValue, getSessionSecret());
  if (!parsed) return null;

  const result = await pool.query(
    `SELECT owner_id, token_hash, expires_at
       FROM guest_sessions
      WHERE id = $1 AND revoked_at IS NULL AND expires_at > now()`,
    [parsed.sessionId],
  );
  const session = result.rows[0];
  if (!session || !sessionTokenHashMatches(session.token_hash, parsed.tokenHash)) return null;

  const refreshed = await pool.query(
    `UPDATE guest_sessions
        SET last_seen_at = now()
      WHERE id = $1 AND revoked_at IS NULL AND expires_at > now()
      RETURNING owner_id, expires_at`,
    [parsed.sessionId],
  );
  if (refreshed.rowCount === 0) return null;

  return {
    sessionId: parsed.sessionId,
    ownerId: refreshed.rows[0].owner_id,
    expiresAt: refreshed.rows[0].expires_at,
  };
}

export async function revokeGuestSession(sessionId) {
  await pool.query(
    `UPDATE guest_sessions
        SET revoked_at = now()
      WHERE id = $1 AND revoked_at IS NULL`,
    [sessionId],
  );
}
