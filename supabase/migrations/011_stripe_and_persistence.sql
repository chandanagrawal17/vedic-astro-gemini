-- Migration 011: Stripe Checkout/Subscriptions, Server-Persisted Hub Reflections & Birth-Time Refresh Cap
-- Idempotent migration: safe to run in Supabase SQL Editor after 001–010.

-- 1. Extend public.blueprints for Stripe fulfillment, 12-Month Forecast subscription, and birth-time refresh cap
ALTER TABLE public.blueprints
  ADD COLUMN IF NOT EXISTS stripe_checkout_session_id TEXT,
  ADD COLUMN IF NOT EXISTS stripe_customer_id TEXT,
  ADD COLUMN IF NOT EXISTS stripe_subscription_id TEXT,
  ADD COLUMN IF NOT EXISTS forecast_subscription_active BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS refresh_count INT NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_blueprints_stripe_session
  ON public.blueprints (stripe_checkout_session_id)
  WHERE stripe_checkout_session_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_blueprints_stripe_subscription
  ON public.blueprints (stripe_subscription_id)
  WHERE stripe_subscription_id IS NOT NULL;

-- Expand unlock_tier check constraint to support both legacy ('one_time_19', 'annual_39')
-- and current commercial SKUs ('one_time_999', 'forecast_monthly_599')
ALTER TABLE public.blueprints
  DROP CONSTRAINT IF EXISTS blueprints_unlock_tier_check;

ALTER TABLE public.blueprints
  ADD CONSTRAINT blueprints_unlock_tier_check CHECK (
    unlock_tier IN ('one_time_19', 'annual_39', 'one_time_999', 'forecast_monthly_599')
  );

-- Backfill forecast_subscription_active for any legacy annual_39 unlocked rows
UPDATE public.blueprints
SET forecast_subscription_active = TRUE
WHERE is_paid = TRUE
  AND unlock_tier IN ('annual_39', 'forecast_monthly_599')
  AND forecast_subscription_active = FALSE;

-- 2. Server-Persisted Hub Reflections (survives across devices & browser sessions)
CREATE TABLE IF NOT EXISTS public.blueprint_reflections (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  chart_id UUID NOT NULL REFERENCES public.natal_charts(id) ON DELETE CASCADE,
  user_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  hook_key TEXT NOT NULL CHECK (
    hook_key IN ('hard_reset', 'relationship', 'career', 'self_sabotage', 'eras')
  ),
  note_text TEXT NOT NULL CHECK (char_length(trim(note_text)) > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_blueprint_reflections_chart_created
  ON public.blueprint_reflections (chart_id, created_at DESC);

ALTER TABLE public.blueprint_reflections ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.blueprint_reflections FROM anon, authenticated;
GRANT SELECT ON public.blueprint_reflections TO authenticated;

DROP POLICY IF EXISTS "Users read own blueprint reflections" ON public.blueprint_reflections;
CREATE POLICY "Users read own blueprint reflections"
  ON public.blueprint_reflections FOR SELECT
  USING (auth.uid() = user_id);

-- 3. Expand funnel_events check constraint with Stripe & Reflection events
ALTER TABLE public.funnel_events
  DROP CONSTRAINT IF EXISTS funnel_events_event_name_check;

ALTER TABLE public.funnel_events
  ADD CONSTRAINT funnel_events_event_name_check CHECK (
    event_name IN (
      'landing_view',
      'onboarding_started',
      'chart_calculated',
      'proof_viewed',
      'accuracy_rated',
      'rated_love_mirror_accuracy',
      'clicked_locked_monthly_timeline',
      'clicked_locked_career_blueprint',
      'clicked_locked_relationship_guide',
      'paywall_viewed',
      'paywall_cta_clicked',
      'beta_unlocked',
      'stripe_checkout_started',
      'stripe_unlocked',
      'forecast_subscription_activated',
      'reflection_saved',
      'brag_card_shared',
      'birth_time_upgraded',
      'daily_command_viewed',
      'daily_memory_tagged',
      'somatic_reset_completed',
      'text_or_wait_checked',
      'focus_calendar_audited',
      'synergy_link_created',
      'synergy_invite_viewed',
      'synergy_compared'
    )
  );
