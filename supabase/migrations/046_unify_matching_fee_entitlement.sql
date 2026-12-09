-- One ₦2,750 fee unlocks both the roommate-matching and co-renting services.
-- Grant co-renting credits to everyone who already paid through either the
-- standalone service-fee link or the co-renting matching-fee link.

WITH fee_transactions AS (
  SELECT DISTINCT ON (right(regexp_replace(user_phone, '\D', '', 'g'), 10))
    right(regexp_replace(user_phone, '\D', '', 'g'), 10) AS phone_key,
    reference,
    COALESCE(paid_at, created_at) AS paid_at
  FROM public.transactions
  WHERE status = 'SUCCESS'
    AND purpose IN ('corenting_matching_fee', 'standalone_service_fee')
  ORDER BY
    right(regexp_replace(user_phone, '\D', '', 'g'), 10),
    COALESCE(paid_at, created_at) DESC
),
eligible AS (
  SELECT DISTINCT ON (u.id)
    u.id AS user_id,
    t.reference,
    t.paid_at,
    rp.payment_updated_at
  FROM public.users u
  LEFT JOIN fee_transactions t
    ON t.phone_key IN (
      right(regexp_replace(COALESCE(u.phone, ''), '\D', '', 'g'), 10),
      right(regexp_replace(COALESCE(u.whatsapp_number, ''), '\D', '', 'g'), 10)
    )
  LEFT JOIN public.roommate_profiles rp
    ON rp.payment_status = 'paid'
    AND (
      rp.user_id = u.id
      OR right(regexp_replace(COALESCE(rp.phone_number, ''), '\D', '', 'g'), 10) IN (
        right(regexp_replace(COALESCE(u.phone, ''), '\D', '', 'g'), 10),
        right(regexp_replace(COALESCE(u.whatsapp_number, ''), '\D', '', 'g'), 10)
      )
    )
  WHERE t.reference IS NOT NULL OR rp.id IS NOT NULL
  ORDER BY u.id, t.paid_at DESC NULLS LAST, rp.payment_updated_at DESC NULLS LAST
)
INSERT INTO public.co_renting_match_credits AS c
  (user_id, credits_total, credits_remaining, matches_used, payment_reference, paid_at)
SELECT
  e.user_id,
  7,
  7,
  0,
  e.reference,
  COALESCE(e.paid_at, e.payment_updated_at, now())
FROM eligible e
ON CONFLICT (user_id) DO UPDATE
SET
  paid_at = COALESCE(c.paid_at, EXCLUDED.paid_at),
  payment_reference = COALESCE(c.payment_reference, EXCLUDED.payment_reference),
  credits_remaining = GREATEST(7 - c.matches_used, c.credits_remaining),
  updated_at = now()
WHERE c.paid_at IS NULL;
