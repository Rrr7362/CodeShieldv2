import { randomUUID } from 'node:crypto';
import { QueueEvents } from 'bullmq';
import { createBullMQRedisConnection, closeRedis } from '../config/redis.js';
import { closeRepositoryIndexingQueue, getRepositoryIndexingQueue } from '../queues/repositoryIndexingQueue.js';

const queue = getRepositoryIndexingQueue();
const events = new QueueEvents('repository-indexing', { connection: createBullMQRedisConnection() });
const jobId = `queue-check-${randomUUID()}`;

try {
  await events.waitUntilReady();
  const job = await queue.add('queue-check', { requestedAt: new Date().toISOString() }, {
    jobId,
    attempts: 1,
    removeOnComplete: true,
    removeOnFail: true,
  });
  const result = await job.waitUntilFinished(events, 15_000);
  if (result?.result !== 'ok') throw new Error('The queue check returned an invalid result.');
  console.log('[queue-check] Passed: the independent worker consumed a deterministic test job.');
} catch (error) {
  console.error(`[queue-check] Failed: ${error.code || error.message}`);
  process.exitCode = 1;
} finally {
  await Promise.all([events.close(), closeRepositoryIndexingQueue(), closeRedis()]);
}
