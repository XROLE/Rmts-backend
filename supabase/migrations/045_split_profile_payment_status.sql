CREATE TYPE profile_payment_status_enum AS ENUM (
  'unpaid',
  'pending',
  'paid',
  'refunded'
);

ALTER TABLE public.roommate_profiles
  ADD COLUMN payment_status profile_payment_status_enum NOT NULL DEFAULT 'unpaid',
  ADD COLUMN payment_updated_at timestamptz;

UPDATE public.roommate_profiles
SET payment_status = 'pending',
    payment_updated_at = updated_at
WHERE status = 'pending_payment';

UPDATE public.roommate_profiles
SET payment_status = 'paid',
    payment_updated_at = updated_at
WHERE status = 'paid';

UPDATE public.roommate_profiles
SET status = 'matched'
WHERE status IN ('pending_payment', 'paid');

DROP TYPE IF EXISTS profile_status_enum_new;
CREATE TYPE profile_status_enum_new AS ENUM (
  'new',
  'matched',
  'rematch',
  'paused',
  'suspended',
  'active'
);

ALTER TABLE public.roommate_profiles ALTER COLUMN status DROP DEFAULT;

ALTER TABLE public.roommate_profiles
  ALTER COLUMN status TYPE profile_status_enum_new
  USING status::text::profile_status_enum_new;

DROP TYPE profile_status_enum;
ALTER TYPE profile_status_enum_new RENAME TO profile_status_enum;

ALTER TABLE public.roommate_profiles
  ALTER COLUMN status SET DEFAULT 'new'::profile_status_enum;

CREATE INDEX idx_roommate_profiles_payment_status
  ON public.roommate_profiles (payment_status);
