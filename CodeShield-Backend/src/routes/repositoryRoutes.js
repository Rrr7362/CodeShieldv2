import { Router } from 'express';
import {
  createIndexingJobController,
  deleteMyRepositoryIndexController,
  getRepositoryIndexingStatusController,
  listMyRepositoryIndexesController,
} from '../controllers/indexingController.js';
import { semanticSearchController } from '../controllers/searchController.js';
import { getRepositoryChunkController } from '../controllers/sourceController.js';
import { requireRepositoryAccess } from '../middleware/authorization.js';
import { requireSession } from '../middleware/sessionAuthentication.js';
import { requireTrustedOrigin } from '../middleware/trustedOrigin.js';

const router = Router();

router.post('/index', requireTrustedOrigin, requireSession, createIndexingJobController);
router.get('/indexes', requireSession, listMyRepositoryIndexesController);
router.delete('/indexes/:indexId', requireTrustedOrigin, requireSession, deleteMyRepositoryIndexController);
router.post('/:repositoryId/search', requireTrustedOrigin, requireSession, requireRepositoryAccess({ minimumRole: 'viewer' }), semanticSearchController);
router.get('/:repositoryId/chunks/:chunkId', requireSession, requireRepositoryAccess({ minimumRole: 'viewer' }), getRepositoryChunkController);
router.get('/:repositoryId/status', requireSession, requireRepositoryAccess({ minimumRole: 'viewer' }), getRepositoryIndexingStatusController);

export default router;
