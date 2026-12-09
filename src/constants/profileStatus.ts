export const PROFILE_STATUSES = [
  'new',
  'matched',
  'rematch',
  'paused',
  'suspended',
  'active',
] as const;

export const UPDATABLE_PROFILE_STATUSES = [
  'matched',
  'rematch',
  'paused',
  'suspended',
  'active',
] as const;

export const PROFILE_PAYMENT_STATUSES = [
  'unpaid',
  'pending',
  'paid',
  'refunded',
] as const;

export type ProfileStatus = (typeof PROFILE_STATUSES)[number];
export type UpdatableProfileStatus = (typeof UPDATABLE_PROFILE_STATUSES)[number];
export type ProfilePaymentStatus = (typeof PROFILE_PAYMENT_STATUSES)[number];
