// /server/src/app.js
// Express application configuration.
// Registers middleware in the correct order.
// Order matters — middleware runs top to bottom.

import express from 'express';
import cors from 'cors';
import helmet from 'helmet';  // npm install helmet
import { config } from './config/index.js';
import { requestLogger } from './middleware/requestLogger.js';
import { globalRateLimiter, healthRateLimiter } from './middleware/rateLimiter.js';
import { errorHandler } from './middleware/errorHandler.js';
import scanRoutes from './routes/scanRoutes.js';
import { getSocketStats } from './socket/socketManager.js';
import { checkDatabaseReadiness } from './config/database.js';
import { checkRedisReadiness } from './config/redis.js';
import sessionRoutes from './routes/sessionRoutes.js';
import repositoryRoutes from './routes/repositoryRoutes.js';
import indexingJobRoutes from './routes/indexingJobRoutes.js';
import chatRoutes from './routes/chatRoutes.js';

const app = express();

// ── Trust Proxy ──────────────────────────────────────────────
// Must be set BEFORE rate limiter so req.ip is correct
if (config.nodeEnv === 'production') {
  app.set('trust proxy', 1);
}

// ── Security Headers ─────────────────────────────────────────
// helmet() sets 11 security-related HTTP headers
// Must be first — before any response can be sent
app.use(helmet());

// ── CORS ─────────────────────────────────────────────────────
// Must be before routes so preflight OPTIONS requests
// are handled correctly
app.use(cors({
  origin: config.clientOrigins,
  credentials: true,
  methods: ['GET', 'POST', 'PATCH', 'DELETE'],
  allowedHeaders: ['Content-Type'],
}));

// ── Body Parser ──────────────────────────────────────────────
// Parse JSON request bodies
// limit: prevent oversized payloads
app.use(express.json({ limit: '10kb' }));

// ── Request Logging ──────────────────────────────────────────
// After body parsing so we could log body if needed
// Before rate limiting so we log even rejected requests
app.use(requestLogger);

// ── Global Rate Limiter ──────────────────────────────────────
// Applied to ALL routes before any route handler runs
app.use(globalRateLimiter);

app.get('/', (req, res) => {
  res.status(200).json({
    success: true,
    message: 'API is running',
    endpoints: {
      health: '/health',
      api: '/api'
    }
  });
});

// ── Health Check ─────────────────────────────────────────────
// Before API routes — health check has no business logic
// Has its own rate limiter (separate from global)
app.get('/health', healthRateLimiter, (req, res) => {
  res.status(200).json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    environment: config.nodeEnv,
    socket: getSocketStats(),
  });
});

// Readiness is additive to the existing liveness contract. Optional RAG
// dependencies are required only after the feature flag is enabled.
app.get('/health/ready', healthRateLimiter, async (req, res) => {
  if (!config.ragEnabled) {
    return res.status(200).json({
      status: 'ready',
      rag: { enabled: false, dependencies: 'not_required' },
    });
  }

  const [database, redis] = await Promise.all([
    checkDatabaseReadiness(),
    checkRedisReadiness(),
  ]);
  const ready = database.available && database.vectorExtensionAvailable && redis.available;

  return res.status(ready ? 200 : 503).json({
    status: ready ? 'ready' : 'not_ready',
    rag: { enabled: true, database, redis },
  });
});

// ── API Routes ───────────────────────────────────────────────
// All business routes under /api prefix
app.use('/api', scanRoutes);
app.use('/api/session', sessionRoutes);
app.use('/api/repositories', repositoryRoutes);
app.use('/api/indexing-jobs', indexingJobRoutes);
app.use('/api/chat', chatRoutes);

// ── 404 Handler ──────────────────────────────────────────────
// Catches requests that didn't match any route
// Must be AFTER all routes, BEFORE error handler
app.use((req, res) => {
  res.status(404).json({
    success: false,
    error: {
      code: 'NOT_FOUND',
      message: `Route ${req.method} ${req.path} not found.`,
    }
  });
});

// ── Global Error Handler ─────────────────────────────────────
// Must be LAST — Express identifies error handlers
// by their 4-argument signature (err, req, res, next)
app.use(errorHandler);

export default app;
