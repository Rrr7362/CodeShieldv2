import { Queue } from 'bullmq';
import { createBullMQRedisConnection } from '../config/redis.js';

export const REPOSITORY_INDEXING_QUEUE = 'repository-indexing';

let queue;

export function getRepositoryIndexingQueue() {
  if (!queue) {
    queue = new Queue(REPOSITORY_INDEXING_QUEUE, {
      connection: createBullMQRedisConnection(),
      defaultJobOptions: {
        attempts: 5,
        backoff: { type: 'exponential', delay: 1_000 },
        removeOnComplete: { age: 60 * 60, count: 1_000 },
        removeOnFail: { age: 24 * 60 * 60, count: 1_000 },
      },
    });
    queue.on('error', (error) => {
      console.error(`[queue] Redis error: ${error.code || 'unknown'}`);
    });
  }
  return queue;
}

export async function closeRepositoryIndexingQueue() {
  if (!queue) return;
  const activeQueue = queue;
  queue = undefined;
  await activeQueue.close();
}
