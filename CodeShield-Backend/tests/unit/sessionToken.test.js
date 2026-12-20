import { describe, expect, it } from 'vitest';
import {
  createSessionCredential,
  parseSessionCredential,
  sessionTokenHashMatches,
} from '../../src/services/sessionToken.js';

const sessionSecret = 'test-session-secret-with-at-least-32-bytes';
const sessionId = '550e8400-e29b-41d4-a716-446655440000';

describe('session token credentials', () => {
  it('verifies a signed token and returns only its database lookup material', () => {
    const issued = createSessionCredential(sessionId, sessionSecret);
    const parsed = parseSessionCredential(issued.cookieValue, sessionSecret);

    expect(parsed.sessionId).toBe(sessionId);
    expect(parsed.tokenHash).toEqual(issued.tokenHash);
    expect(issued.cookieValue).not.toContain(issued.tokenHash.toString('hex'));
  });

  it('rejects modified or malformed credentials', () => {
    const issued = createSessionCredential(sessionId, sessionSecret);

    expect(parseSessionCredential(`${issued.cookieValue}x`, sessionSecret)).toBeNull();
    expect(parseSessionCredential('not.a.session', sessionSecret)).toBeNull();
    expect(parseSessionCredential(issued.cookieValue, `${sessionSecret}-wrong`)).toBeNull();
  });

  it('compares stored token hashes safely and rejects mismatched lengths', () => {
    const issued = createSessionCredential(sessionId, sessionSecret);

    expect(sessionTokenHashMatches(issued.tokenHash, Buffer.from(issued.tokenHash))).toBe(true);
    expect(sessionTokenHashMatches(issued.tokenHash, Buffer.alloc(4))).toBe(false);
  });
});
