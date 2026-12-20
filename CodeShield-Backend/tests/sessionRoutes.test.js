import { beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';

process.env.GITHUB_TOKEN ||= 'test-github-token';
process.env.GEMINI_API_KEY ||= 'test-gemini-api-key';
process.env.CLIENT_URL ||= 'http://localhost:5173';

let app;
beforeAll(async () => {
  ({ default: app } = await import('../src/app.js'));
});

describe('guest session routes', () => {
  it('rejects session inspection without a cookie', async () => {
    const response = await request(app).get('/api/session/me').expect(401);

    expect(response.body).toMatchObject({
      success: false,
      error: { code: 'SESSION_REQUIRED' },
    });
  });

  it('rejects guest session creation without a trusted Origin before using the database', async () => {
    const response = await request(app)
      .post('/api/session/guest')
      .send({})
      .expect(403);

    expect(response.body).toMatchObject({
      success: false,
      error: { code: 'UNTRUSTED_ORIGIN' },
    });
    expect(response.headers['set-cookie']).toBeUndefined();
  });
});
