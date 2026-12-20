import { createHash } from 'node:crypto';

/** Stable SHA-256 hash of the exact UTF-8 chunk text. */
export function hashContent(content) {
  return createHash('sha256').update(String(content), 'utf8').digest('hex');
}
