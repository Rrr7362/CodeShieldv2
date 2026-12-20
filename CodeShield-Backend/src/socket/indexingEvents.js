import { QueueEvents } from 'bullmq';
import { createBullMQRedisConnection } from '../config/redis.js';
import { REPOSITORY_INDEXING_QUEUE } from '../queues/repositoryIndexingQueue.js';
import { getIndexingJobBroadcastState } from '../services/indexing/indexingJobService.js';
import { getIO } from './socketManager.js';

let queueEvents;

export async function startIndexingEvents() {
  if (queueEvents) return stopIndexingEvents;
  const events = new QueueEvents(REPOSITORY_INDEXING_QUEUE, {
    connection: createBullMQRedisConnection(),
  });
  queueEvents = events;
  events.on('error', (error) => {
    console.error(`[index-events] Queue connection error: ${error.code || 'unknown'}`);
  });
  events.on('active', (event) => publishQueueJobEvent(event.jobId, 'index-started'));
  events.on('progress', (event) => publishQueueJobEvent(event.jobId, 'index-progress'));
  events.on('completed', (event) => publishQueueJobEvent(event.jobId, 'index-completed'));
  events.on('failed', (event) => publishQueueJobEvent(event.jobId, 'index-failed'));
  await events.waitUntilReady();
  return stopIndexingEvents;
}

export async function publishJobEvent(jobId, eventName) {
  try {
    const state = await getIndexingJobBroadcastState(jobId);
    if (!state) return;
    // Intermediate BullMQ retry failures remain active in PostgreSQL. Do not
    // announce a terminal failure until the authoritative row says it failed.
    if (eventName === 'index-failed' && state.status !== 'failed' && state.status !== 'cancelled') return;
    if (eventName === 'index-completed'
        && (state.status !== 'completed' || state.index_status !== 'ready')
        && state.status !== 'cancelled') return;
    if (state.status === 'cancelled') eventName = 'index-cancelled';
    const safeState = {
      jobId: state.job_id,
      repositoryId: state.repository_id,
      indexId: state.index_id,
      status: state.status,
      indexStatus: state.index_status,
      progress: state.progress,
      stage: state.current_stage,
      ...(state.error_code ? { errorCode: state.error_code } : {}),
    };
    getIO().to(`indexing:${jobId}`).emit(eventName, safeState);
  } catch (error) {
    console.error(`[index-events] Could not publish job state: ${error.code || 'DATABASE_ERROR'}`);
  }
}

function publishQueueJobEvent(queueJobId, eventName) {
  // Queue IDs are `${database UUID}-${attempt generation}`; keep the UUID as
  // the stable public identifier even when a failed job is manually retried.
  const jobId = typeof queueJobId === 'string' ? queueJobId.slice(0, 36) : '';
  if (/^[0-9a-f-]{36}$/i.test(jobId)) {
    publishJobEvent(jobId, eventName);
  }
}

export async function stopIndexingEvents() {
  if (!queueEvents) return;
  const activeEvents = queueEvents;
  queueEvents = undefined;
  await activeEvents.close();
}
