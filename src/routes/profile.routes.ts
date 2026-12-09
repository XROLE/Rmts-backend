import { Router } from 'express';
import { validate } from '../middleware/validate.js';
import { requireAuth } from '../middleware/auth.js';
import { requireAdmin } from '../middleware/requireAdmin.js';
import { requireSuperAdmin } from '../middleware/requireSuperAdmin.js';
import {
  createProfileSchema,
  deleteProfileSchema,
  getAllUsersSchema,
  getProfileByLookupSchema,
  searchProfilesSchema,
  updateProfileSchema,
  updateProfileStatusSchema,
  updateProfilePaymentStatusSchema,
} from '../schemas/profile.schema.js';
import {
  createProfile,
  deleteRoommateProfile,
  getAllUsers,
  getProfileByLookup,
  getProfileStats,
  searchProfiles,
  updateProfileByPhone,
  updateProfileStatus,
  updateProfilePaymentStatus,
} from '../controllers/profile.controller.js';

const router = Router();

// Public: profile creation (registration without auth credentials).
router.post('/', validate(createProfileSchema), createProfile);

// Sido/WhatsApp context: update a roommate request by the owner's phone number.
// Trusted only when called from the authenticated WhatsApp conversation.
router.patch(
  '/by-phone',
  validate(updateProfileSchema),
  updateProfileByPhone,
);

// Admin-only: set a roommate request to paused or suspended. Pausing/suspending
// stops matching and notifies the user via a Sido WhatsApp template.
router.patch(
  '/:id/status',
  requireAuth,
  requireAdmin,
  validate(updateProfileStatusSchema),
  updateProfileStatus,
);

router.patch(
  '/:id/payment-status',
  requireAuth,
  requireAdmin,
  validate(updateProfilePaymentStatusSchema),
  updateProfilePaymentStatus,
);

// Super-admin-only: soft-delete (deactivate) a roommate profile by id.
router.delete(
  '/:id',
  requireAuth,
  requireSuperAdmin,
  validate(deleteProfileSchema),
  deleteRoommateProfile,
);

// Admin-only: dashboard profile lifecycle metrics.
router.get('/stats', requireAuth, requireAdmin, getProfileStats);

// Admin-only: paginated list of all roommate profiles.
router.get(
  '/',
  requireAuth,
  requireAdmin,
  validate(getAllUsersSchema),
  getAllUsers,
);

// Admin-only: filtered search over roommate profiles (state required).
router.get(
  '/search',
  requireAuth,
  requireAdmin,
  validate(searchProfilesSchema),
  searchProfiles,
);

// Admin-only: look up a single roommate profile by email or phone number.
router.get(
  '/lookup',
  requireAuth,
  requireAdmin,
  validate(getProfileByLookupSchema),
  getProfileByLookup,
);

export default router;