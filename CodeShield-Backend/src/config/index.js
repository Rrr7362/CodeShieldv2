// config/index.js
// Single source of truth for all environment variables.
// The app fails fast here if required secrets are missing.

import dotenv from 'dotenv';
import { ragConfig } from './ragConfig.js';
dotenv.config();

const requiredEnvVars = [
  'GITHUB_TOKEN',
  'GEMINI_API_KEY',
  'CLIENT_URL'
];

// Validate on startup — fail fast, fail loudly
for (const varName of requiredEnvVars) {
  if (!process.env[varName]) {
    // We throw synchronously — this crashes the process at boot
    // which is exactly what we want. A server running without
    // required secrets is more dangerous than a server that
    // refuses to start.
    throw new Error(`FATAL: Missing required environment variable: ${varName}`);
  }
}

const nodeEnv = process.env.NODE_ENV || 'development';
const isDevelopment = nodeEnv === 'development';
const clientUrl = process.env.CLIENT_URL;
const configuredClientOrigins = clientUrl.split(',').map((value) => {
  try {
    return new URL(value.trim()).origin;
  } catch {
    return null;
  }
}).filter(Boolean);
if (configuredClientOrigins.length === 0) {
  throw new Error('FATAL: CLIENT_URL must contain at least one valid frontend origin.');
}
const clientOrigins = nodeEnv === 'production'
  ? [...new Set(configuredClientOrigins)]
  : [...new Set([...configuredClientOrigins, 'http://localhost:5173', 'http://127.0.0.1:5173'])];

export const config = {
  port: Number(process.env.PORT) || 3000,
  nodeEnv,
  githubToken: process.env.GITHUB_TOKEN,
  geminiApiKey: process.env.GEMINI_API_KEY,
  clientUrl,
  clientOrigins,
  databaseUrl: process.env.DATABASE_URL || 'postgres://codeshield:replace_with_local_password@127.0.0.1:5432/codeshield',
  redisUrl: process.env.REDIS_URL || 'redis://127.0.0.1:6379',
  ragEnabled: ragConfig.enabled,
  ragConfig,
  databasePoolMax: ragConfig.databasePoolMax,
  rateLimitWindowMs:
    Number(process.env.RATE_LIMIT_WINDOW_MS) || (isDevelopment ? 60_000 : 3_600_000),
  rateLimitMaxScans:
    Number(process.env.RATE_LIMIT_MAX_SCANS) || (isDevelopment ? 15 : 5),
};
