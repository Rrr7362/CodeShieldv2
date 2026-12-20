import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export function hashSessionToken(token) {
  return createHash('sha256').update(token).digest();
}

export function createSessionCredential(sessionId, sessionSecret) {
  const token = randomBytes(32).toString('base64url');
  const payload = `${sessionId}.${token}`;
  const signature = createHmac('sha256', sessionSecret).update(payload).digest('base64url');

  return {
    cookieValue: `${payload}.${signature}`,
    tokenHash: hashSessionToken(token),
  };
}

export function parseSessionCredential(cookieValue, sessionSecret) {
  if (typeof cookieValue !== 'string') return null;

  const parts = cookieValue.split('.');
  if (parts.length !== 3) return null;
  const [sessionId, token, signature] = parts;

  if (!SESSION_ID_PATTERN.test(sessionId) || !TOKEN_PATTERN.test(token) || !TOKEN_PATTERN.test(signature)) {
    return null;
  }

  const expectedSignature = createHmac('sha256', sessionSecret)
    .update(`${sessionId}.${token}`)
    .digest();
  const receivedSignature = Buffer.from(signature, 'base64url');

  if (receivedSignature.length !== expectedSignature.length ||
      !timingSafeEqual(receivedSignature, expectedSignature)) {
    return null;
  }

  return { sessionId, tokenHash: hashSessionToken(token) };
}

export function sessionTokenHashMatches(storedHash, submittedHash) {
  return Buffer.isBuffer(storedHash) && Buffer.isBuffer(submittedHash) &&
    storedHash.length === submittedHash.length && timingSafeEqual(storedHash, submittedHash);
}
