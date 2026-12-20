import { describe, expect, it } from 'vitest';
import { hasRequiredRole } from '../../src/middleware/authorization.js';

describe('repository access roles', () => {
  it('allows a role to perform its own and lower privilege operations', () => {
    expect(hasRequiredRole('owner', 'owner')).toBe(true);
    expect(hasRequiredRole('owner', 'editor')).toBe(true);
    expect(hasRequiredRole('editor', 'viewer')).toBe(true);
    expect(hasRequiredRole('viewer', 'viewer')).toBe(true);
  });

  it('rejects lower privilege and unknown roles', () => {
    expect(hasRequiredRole('viewer', 'editor')).toBe(false);
    expect(hasRequiredRole('editor', 'owner')).toBe(false);
    expect(hasRequiredRole('unknown', 'viewer')).toBe(false);
  });
});
