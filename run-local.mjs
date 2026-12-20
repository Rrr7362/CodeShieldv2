import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const backend = path.join(root, 'CodeShield-Backend');
const frontend = path.join(root, 'CodeShield-Frontend');
const children = new Map();

function log(name, message) {
  for (const line of String(message).split(/\r?\n/).filter(Boolean)) {
    console.log(`[${name}] ${line}`);
  }
}

function start(name, cwd, args) {
  const child = spawn(process.execPath, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  children.set(name, child);
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => log(name, chunk));
  child.stderr.on('data', (chunk) => log(name, chunk));
  child.once('error', (error) => log(name, `Could not start: ${error.message}`));
  child.once('exit', (code, signal) => {
    children.delete(name);
    log(name, `stopped (${signal || `exit ${code}`})`);
  });
}

async function responds(url) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(1_000) });
    return response.ok;
  } catch {
    return false;
  }
}

async function hasIndexingWorker(backendEnv) {
  const requireBackend = createRequire(path.join(backend, 'package.json'));
  const Redis = requireBackend('ioredis');
  const { Queue } = requireBackend('bullmq');
  const env = requireBackend('dotenv').parse(backendEnv);
  const connection = new Redis(env.REDIS_URL || 'redis://127.0.0.1:6379', {
    lazyConnect: true,
    connectTimeout: 1_500,
    maxRetriesPerRequest: null,
  });
  const queue = new Queue('repository-indexing', { connection });
  try {
    return (await queue.getWorkers()).length > 0;
  } finally {
    await queue.close().catch(() => {});
    connection.disconnect();
  }
}

async function main() {
  const backendEnv = await readFile(path.join(backend, '.env'), 'utf8').catch(() => '');
  const ragEnabled = /^\s*RAG_ENABLED\s*=\s*true\s*$/im.test(backendEnv);

  if (await responds('http://localhost:3000/health')) console.log('[API] already running at http://localhost:3000');
  else start('API', backend, [path.join(backend, 'node_modules', 'nodemon', 'bin', 'nodemon.js')]);
  if (await responds('http://localhost:5173')) console.log('[WEB] already running at http://localhost:5173');
  else start('WEB', frontend, [path.join(frontend, 'node_modules', 'vite', 'bin', 'vite.js')]);
  if (ragEnabled) {
    try {
      if (await hasIndexingWorker(backendEnv)) console.log('[WORKER] indexing worker already running');
      else start('WORKER', backend, [path.join(backend, 'src', 'workers', 'repositoryIndexingWorker.js')]);
    } catch (error) {
      log('WORKER', `Could not check Redis (${error.code || error.message}); starting the worker.`);
      start('WORKER', backend, [path.join(backend, 'src', 'workers', 'repositoryIndexingWorker.js')]);
    }
  }

  console.log('\nCodeShield local processes started.');
  console.log('Frontend: http://localhost:5173');
  console.log('API health: http://localhost:3000/health');
  if (ragEnabled) console.log('Repository indexing worker: enabled');
  else console.log('Repository chat/indexing: disabled; set RAG_ENABLED=true after database setup.');
  console.log('Press Ctrl+C to stop all started processes.\n');
}

function stopAll() {
  for (const child of children.values()) {
    if (!child.killed) child.kill('SIGINT');
  }
}

process.once('SIGINT', stopAll);
process.once('SIGTERM', stopAll);

main().catch((error) => {
  console.error(`[local] ${error.message}`);
  stopAll();
  process.exitCode = 1;
});
