import { AppError } from '../utils/AppError.js';
import {
  findAccessibleCitation,
  findAccessibleChatSession,
  findAccessibleIndex,
  findAccessibleIndexingJob,
  findAccessibleRepository,
} from '../repositories/repositoryStore.js';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ROLE_RANK = { viewer: 1, editor: 2, owner: 3 };

export function hasRequiredRole(actualRole, minimumRole) {
  return (ROLE_RANK[actualRole] || 0) >= (ROLE_RANK[minimumRole] || Number.POSITIVE_INFINITY);
}

function resourceAccess({ idParam, minimumRole = 'viewer', lookup, attachAs }) {
  return async (req, res, next) => {
    try {
      const resourceId = req.params[idParam];
      if (!UUID_PATTERN.test(resourceId || '')) {
        throw new AppError(`A valid ${idParam} is required.`, 400, 'INVALID_RESOURCE_ID');
      }
      if (!req.auth?.ownerId) {
        throw new AppError('A valid guest session is required.', 401, 'SESSION_REQUIRED');
      }

      const resource = await lookup(resourceId, req.auth.ownerId);
      // Return 404 for absent and inaccessible resources to avoid leaking IDs.
      if (!resource) {
        throw new AppError('The requested resource was not found.', 404, 'RESOURCE_NOT_FOUND');
      }
      if (resource.access_role && !hasRequiredRole(resource.access_role, minimumRole)) {
        throw new AppError('You do not have permission to access this resource.', 403, 'ACCESS_DENIED');
      }

      req[attachAs] = resource;
      return next();
    } catch (error) {
      return next(error);
    }
  };
}

export const requireRepositoryAccess = (options = {}) => resourceAccess({
  idParam: options.idParam || 'repositoryId',
  minimumRole: options.minimumRole || 'viewer',
  lookup: findAccessibleRepository,
  attachAs: 'authorizedRepository',
});

export const requireIndexAccess = (options = {}) => resourceAccess({
  idParam: options.idParam || 'indexId',
  minimumRole: options.minimumRole || 'viewer',
  lookup: findAccessibleIndex,
  attachAs: 'authorizedIndex',
});

export const requireIndexingJobAccess = (options = {}) => resourceAccess({
  idParam: options.idParam || 'jobId',
  minimumRole: options.minimumRole || 'viewer',
  lookup: findAccessibleIndexingJob,
  attachAs: 'authorizedIndexingJob',
});

export const requireChatSessionAccess = (options = {}) => resourceAccess({
  idParam: options.idParam || 'chatSessionId',
  minimumRole: options.minimumRole || 'viewer',
  lookup: findAccessibleChatSession,
  attachAs: 'authorizedChatSession',
});

export const requireCitationAccess = (options = {}) => resourceAccess({
  idParam: options.idParam || 'citationId',
  minimumRole: options.minimumRole || 'viewer',
  lookup: findAccessibleCitation,
  attachAs: 'authorizedCitation',
});
