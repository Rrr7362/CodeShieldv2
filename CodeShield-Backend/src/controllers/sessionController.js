import { createGuestSession, revokeGuestSession } from '../services/guestSessionService.js';
import { getSessionCookieName, getSessionCookieOptions } from '../middleware/sessionAuthentication.js';

export async function createGuestSessionController(req, res, next) {
  try {
    const session = await createGuestSession();
    res.cookie(getSessionCookieName(), session.cookieValue, getSessionCookieOptions());
    return res.status(201).json({
      success: true,
      data: { ownerId: session.ownerId, expiresAt: session.expiresAt },
    });
  } catch (error) {
    return next(error);
  }
}

export function getCurrentSessionController(req, res) {
  return res.status(200).json({
    success: true,
    data: { ownerId: req.auth.ownerId, expiresAt: req.auth.expiresAt },
  });
}

export async function revokeCurrentSessionController(req, res, next) {
  try {
    await revokeGuestSession(req.auth.sessionId);
    res.clearCookie(getSessionCookieName(), getSessionCookieOptions());
    return res.status(204).end();
  } catch (error) {
    return next(error);
  }
}
