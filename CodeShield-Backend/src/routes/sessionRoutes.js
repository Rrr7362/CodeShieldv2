import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import {
  createGuestSessionController,
  getCurrentSessionController,
  revokeCurrentSessionController,
} from '../controllers/sessionController.js';
import { requireSession } from '../middleware/sessionAuthentication.js';
import { requireTrustedOrigin } from '../middleware/trustedOrigin.js';

const router = Router();

const guestSessionLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res) => res.status(429).json({
    success: false,
    error: { code: 'SESSION_RATE_LIMITED', message: 'Too many guest sessions were requested. Try again later.' },
  }),
});

router.post('/guest', guestSessionLimiter, requireTrustedOrigin, createGuestSessionController);
router.get('/me', requireSession, getCurrentSessionController);
router.delete('/', requireTrustedOrigin, requireSession, revokeCurrentSessionController);

export default router;
