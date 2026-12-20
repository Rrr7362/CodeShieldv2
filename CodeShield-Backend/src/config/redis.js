import Redis from 'ioredis';
import 'dotenv/config';

const RETRY_DELAY_CAP_MS = 2_000;
const CONNECT_TIMEOUT_MS = 2_000;
const COMMAND_TIMEOUT_MS = 2_500;

function connectionOptions({ forBullMQ = false } = {}) {
  return {
    lazyConnect: true,
    connectTimeout: CONNECT_TIMEOUT_MS,
    // BullMQ requires a worker connection to keep retrying until Redis returns.
    // Normal API commands fail quickly instead of accumulating in an offline queue.
    maxRetriesPerRequest: forBullMQ ? null : 1,
    enableOfflineQueue: forBullMQ,
    ...(forBullMQ ? {} : { commandTimeout: COMMAND_TIMEOUT_MS }),
    retryStrategy: (attempt) => Math.min(attempt * 250, RETRY_DELAY_CAP_MS),
  };
}

let applicationRedis;

function observeConnection(client, name) {
  let outageLogged = false;

  client.on('error', (error) => {
    if (outageLogged) return;
    outageLogged = true;
    console.error(`[redis:${name}] Connection error: ${error.code || 'unknown'}`);
  });

  client.on('ready', () => {
    if (!outageLogged) return;
    outageLogged = false;
    console.info(`[redis:${name}] Connection recovered`);
  });
}

/** Shared, non-blocking Redis connection for API health checks and cache commands. */
export function getRedisClient() {
  if (!applicationRedis) {
    applicationRedis = new Redis(process.env.REDIS_URL || 'redis://127.0.0.1:6379', connectionOptions());
    observeConnection(applicationRedis, 'api');
  }
  return applicationRedis;
}

/** BullMQ needs dedicated Redis connections with unlimited per-request retries. */
export function createBullMQRedisConnection() {
  const connection = new Redis(process.env.REDIS_URL || 'redis://127.0.0.1:6379', connectionOptions({ forBullMQ: true }));
  observeConnection(connection, 'bullmq');
  return connection;
}

export async function checkRedisReadiness() {
  try {
    const response = await getRedisClient().ping();
    return { available: response === 'PONG' };
  } catch (error) {
    return {
      available: false,
      errorCode: error.code || (error.message === 'Command timed out' ? 'REDIS_TIMEOUT' : 'REDIS_UNAVAILABLE'),
    };
  }
}

export async function closeRedis() {
  if (!applicationRedis) return;

  const client = applicationRedis;
  applicationRedis = undefined;

  if (client.status === 'ready') {
    await client.quit();
  } else {
    client.disconnect();
  }
}
