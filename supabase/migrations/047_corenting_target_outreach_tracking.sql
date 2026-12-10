-- Track whether the target co-renter was actually notified, so Sido can retry
-- instead of claiming a request was sent when the WhatsApp send failed.

ALTER TABLE public.co_renting_connection_requests
  ADD COLUMN IF NOT EXISTS target_notified_at timestamptz,
  ADD COLUMN IF NOT EXISTS target_outreach_attempts integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS target_outreach_error text;

ALTER TABLE public.co_renting_connection_requests
  DROP CONSTRAINT IF EXISTS co_renting_connection_requests_state_check;

ALTER TABLE public.co_renting_connection_requests
  ADD CONSTRAINT co_renting_connection_requests_state_check
  CHECK (state IN (
    'awaiting_requester_decision',
    'awaiting_payment',
    'awaiting_target_outreach',
    'pending_target_approval',
    'connected',
    'declined',
    'declined_by_requester'
  ));

CREATE INDEX IF NOT EXISTS idx_corenting_requests_outreach
  ON public.co_renting_connection_requests (state, target_notified_at);
