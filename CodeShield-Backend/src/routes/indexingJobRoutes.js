import { Router } from 'express';
import { cancelIndexingJobController } from '../controllers/indexingController.js';
import { requireIndexingJobAccess } from '../middleware/authorization.js';
import { requireSession } from '../middleware/sessionAuthentication.js';
import { requireTrustedOrigin } from '../middleware/trustedOrigin.js';

const router = Router();

router.post('/:jobId/cancel', requireTrustedOrigin, requireSession, requireIndexingJobAccess({ minimumRole: 'editor' }), cancelIndexingJobController);

export default router;
