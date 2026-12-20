import { Router } from 'express';
import {
  createChatSessionController,
  deleteChatSessionController,
  getChatMessagesController,
  listChatSessionsController,
  renameChatSessionController,
  streamChatMessageController,
} from '../controllers/chatController.js';
import { requireChatSessionAccess } from '../middleware/authorization.js';
import { requireSession } from '../middleware/sessionAuthentication.js';
import { requireTrustedOrigin } from '../middleware/trustedOrigin.js';

const router = Router();

router.post('/sessions', requireTrustedOrigin, requireSession, createChatSessionController);
router.get('/sessions', requireSession, listChatSessionsController);
router.get('/sessions/:sessionId/messages', requireSession, requireChatSessionAccess({ idParam: 'sessionId' }), getChatMessagesController);
router.post('/sessions/:sessionId/messages', requireTrustedOrigin, requireSession, requireChatSessionAccess({ idParam: 'sessionId' }), streamChatMessageController);
router.patch('/sessions/:sessionId', requireTrustedOrigin, requireSession, requireChatSessionAccess({ idParam: 'sessionId' }), renameChatSessionController);
router.delete('/sessions/:sessionId', requireTrustedOrigin, requireSession, requireChatSessionAccess({ idParam: 'sessionId' }), deleteChatSessionController);

export default router;
