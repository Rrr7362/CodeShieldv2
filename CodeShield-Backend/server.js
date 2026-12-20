// server.js — Entry point
// Responsibilities: import app, create HTTP server,
// attach Socket.IO, start listening.

import http from 'http';
import app from './src/app.js';
import { config } from './src/config/index.js';
import { closeSocket, initSocket } from './src/socket/socketManager.js';
import { closeDatabase } from './src/config/database.js';
import { closeRedis } from './src/config/redis.js';
import { ragConfig } from './src/config/ragConfig.js';
import { closeRepositoryIndexingQueue } from './src/queues/repositoryIndexingQueue.js';
import { startIndexingOutboxReconciler } from './src/services/indexing/indexingJobService.js';
import { startIndexingEvents, stopIndexingEvents } from './src/socket/indexingEvents.js';

// Create a raw HTTP server wrapping the Express app.
// We need this because Socket.IO attaches to the HTTP server
// directly, not to the Express app object.
const server = http.createServer(app);

// Initialize Socket.IO on the HTTP server
initSocket(server);

const stopIndexingReconciler = ragConfig.enabled ? startIndexingOutboxReconciler() : () => {};
if (ragConfig.enabled) {
  startIndexingEvents().catch((error) => {
    console.error(`[index-events] Redis event relay unavailable: ${error.code || 'REDIS_UNAVAILABLE'}`);
  });
}

server.listen(config.port, () => {
  console.log(`[server] Running on port ${config.port} in ${config.nodeEnv} mode`);
});

let shutdownStarted = false;

async function shutdown(signal) {
  if (shutdownStarted) return;
  shutdownStarted = true;
  console.log(`[server] ${signal} received; closing connections`);

  const forceExitTimer = setTimeout(() => {
    console.error('[server] Graceful shutdown timed out');
    process.exit(1);
  }, 10_000);
  forceExitTimer.unref();

  try {
    // Socket.IO owns the HTTP listener and closes it after connected clients.
    await new Promise((resolve) => closeSocket(resolve));
    stopIndexingReconciler();
    await Promise.all([
      closeDatabase(),
      closeRedis(),
      closeRepositoryIndexingQueue(),
      stopIndexingEvents(),
    ]);
    process.exitCode = 0;
  } catch (error) {
    console.error(`[server] Shutdown error: ${error.code || error.message}`);
    process.exitCode = 1;
  } finally {
    clearTimeout(forceExitTimer);
  }
}

process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));
