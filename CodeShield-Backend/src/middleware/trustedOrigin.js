import { config } from '../config/index.js';
import { AppError } from '../utils/AppError.js';

export function requireTrustedOrigin(req, res, next) {
  const requestOrigin = req.get('origin');
  const allowedOrigins = [...config.clientOrigins];

  if (config.nodeEnv !== 'production') {
    allowedOrigins.push('http://localhost:5173', 'http://127.0.0.1:5173');
  }

  if (!requestOrigin || !allowedOrigins.includes(requestOrigin)) {
    return next(new AppError('This request must come from the CodeShield frontend.', 403, 'UNTRUSTED_ORIGIN'));
  }

  return next();
}
