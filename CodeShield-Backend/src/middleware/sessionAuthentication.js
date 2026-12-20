import { config } from '../config/index.js';
import { resolveGuestSession } from '../services/guestSessionService.js';
import { AppError } from '../utils/AppError.js';

export function getSessionCookieName() {
  return config.nodeEnv === 'production' ? '__Host-codeshield_session' : 'codeshield_session';
}

export function getSessionCookieOptions() {
  const production = config.nodeEnv === 'production';
  return {
    httpOnly: true,
    secure: production,
    sameSite: production ? 'none' : 'lax',
    path: '/',
    maxAge: 30 * 24 * 60 * 60 * 1000,
  };
}

export function readCookie(header, cookieName = getSessionCookieName()) {
  if (typeof header !== 'string') return null;
  for (const part of header.split(';')) {
    const separator = part.indexOf('=');
    if (separator < 0) continue;
    if (part.slice(0, separator).trim() === cookieName) {
      return part.slice(separator + 1).trim() || null;
    }
  }
  return null;
}

export async function requireSession(req, res, next) {
  try {
    const cookieValue = readCookie(req.headers.cookie);
    if (!cookieValue) {
      throw new AppError('A guest session is required.', 401, 'SESSION_REQUIRED');
    }

    const session = await resolveGuestSession(cookieValue);
    if (!session) {
      throw new AppError('The guest session is invalid or expired.', 401, 'SESSION_INVALID');
    }

    req.auth = session;
    return next();
  } catch (error) {
    return next(error);
  }
}
