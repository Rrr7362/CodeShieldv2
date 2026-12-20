import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const apiBase = (process.env.API_URL || 'http://localhost:3000').replace(/\/$/, '');
const frontendOrigin = process.env.CLIENT_URL || 'http://localhost:5173';
const repositoryUrl = process.env.EVAL_REPOSITORY_URL;
if (!repositoryUrl) {
  console.error('Set EVAL_REPOSITORY_URL to a public repository URL before running retrieval evaluation.');
  process.exitCode = 1;
} else {
  try {
    const casesPath = fileURLToPath(new URL('../../tests/evaluation/retrieval-cases.json', import.meta.url));
    const cases = JSON.parse(await readFile(casesPath, 'utf8'));
    const request = async (url, options = {}) => {
      const response = await fetch(`${apiBase}${url}`, {
        ...options,
        headers: { Origin: frontendOrigin, ...(options.body ? { 'Content-Type': 'application/json' } : {}), ...(options.headers || {}) },
      });
      const payload = response.status === 204 ? null : await response.json().catch(() => null);
      if (!response.ok) throw new Error(`${options.method || 'GET'} ${url}: ${payload?.error?.message || response.status}`);
      return { response, payload };
    };
    const sessionResponse = await fetch(`${apiBase}/api/session/guest`, { method: 'POST', headers: { Origin: frontendOrigin } });
    if (!sessionResponse.ok) throw new Error(`Could not create evaluation session (${sessionResponse.status}).`);
    const cookieHeader = sessionResponse.headers.get('set-cookie');
    if (!cookieHeader) throw new Error('The API did not return a guest-session cookie.');
    const cookie = cookieHeader.split(';', 1)[0];
    const authorizedRequest = async (url, options = {}) => request(url, { ...options, headers: { Cookie: cookie, ...(options.headers || {}) } });

    console.log(`Indexing ${repositoryUrl} for ${cases.length} retrieval queries…`);
    const { payload: start } = await authorizedRequest('/api/repositories/index', { method: 'POST', body: JSON.stringify({ repositoryUrl }) });
    const { repositoryId } = start.data;
    let indexStatus = start.data.status;
    for (let attempt = 0; attempt < 900 && indexStatus !== 'ready' && indexStatus !== 'failed'; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      const { payload } = await authorizedRequest(`/api/repositories/${repositoryId}/status`);
      indexStatus = payload.data?.index_status || payload.data?.status;
      if (attempt % 15 === 0) console.log(`Index status: ${indexStatus || 'waiting'}…`);
    }
    if (indexStatus !== 'ready') throw new Error(`Repository indexing did not become ready (status: ${indexStatus || 'unknown'}).`);

    let reciprocalRank = 0;
    let hitAt8 = 0;
    let expectedPathRecall = 0;
    for (let index = 0; index < cases.length; index += 1) {
      const evaluationCase = cases[index];
      const { payload } = await authorizedRequest(`/api/repositories/${repositoryId}/search`, {
        method: 'POST', body: JSON.stringify({ query: evaluationCase.query, mode: 'hybrid', limit: 8 }),
      });
      const results = payload.data.results || [];
      const expected = evaluationCase.relevantPaths.map((item) => item.toLowerCase());
      const rank = results.findIndex((result) => expected.includes(String(result.filePath).toLowerCase()));
      if (rank >= 0) {
        reciprocalRank += 1 / (rank + 1);
        hitAt8 += 1;
      }
      const matched = new Set(results.map((item) => String(item.filePath).toLowerCase()).filter((item) => expected.includes(item)));
      expectedPathRecall += matched.size / expected.length;
      console.log(`${String(index + 1).padStart(2, '0')}/${cases.length} MRR ${rank < 0 ? '0.00' : (1 / (rank + 1)).toFixed(2)} · ${evaluationCase.query}`);
    }
    console.log(JSON.stringify({
      repositoryUrl,
      evaluatedQueries: cases.length,
      hitRateAt8: Number((hitAt8 / cases.length).toFixed(4)),
      meanReciprocalRankAt8: Number((reciprocalRank / cases.length).toFixed(4)),
      expectedPathRecallAt8: Number((expectedPathRecall / cases.length).toFixed(4)),
      note: 'Review retrieved evidence manually before treating these metrics as accepted quality results.',
    }, null, 2));
  } catch (error) {
    console.error(`[retrieval-eval] ${error.message}`);
    process.exitCode = 1;
  }
}
