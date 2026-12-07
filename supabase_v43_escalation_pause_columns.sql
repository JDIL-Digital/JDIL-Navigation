-- ═══════════════════════════════════════════════════════════════════════════
-- supabase_v43_escalation_pause_columns.sql
-- 4-stage escalation email system — PAUSE + day-counter columns on po_orders.
--
-- Adds an escalation_paused flag (+ audit trail) and escalation_first_sent_at.
--
-- IMPORTANT — this is SEMANTICALLY SEPARATE from the existing v17
-- alert_grace_period columns:
--   • alert_grace_period  → "known backlog"; the OLD stale checker still EMAILS it.
--   • escalation_paused    → the NEW escalation cron SILENCES the PO completely.
-- Keep them distinct so pausing never gets confused with grace-period tagging.
--
-- escalation_first_sent_at drives the stage counter:
--   stage = f(NOW() - escalation_first_sent_at)
-- It is stamped on the PO's FIRST escalation email. A fresh launch therefore
-- starts every current-overdue PO at Stage 1 (no backdating).
--
-- Adds 5 nullable/defaulted columns. Touches NO existing data. All ADD COLUMN
-- IF NOT EXISTS → safe to re-run. Run once in the Supabase SQL Editor.
-- (Filed as v43: v40/v41/v42 were already taken by earlier migrations.)
-- ═══════════════════════════════════════════════════════════════════════════

ALTER TABLE public.po_orders
  ADD COLUMN IF NOT EXISTS escalation_paused        BOOLEAN DEFAULT false NOT NULL,
  ADD COLUMN IF NOT EXISTS escalation_paused_reason TEXT,
  ADD COLUMN IF NOT EXISTS escalation_paused_at     TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS escalation_paused_by     TEXT,
  ADD COLUMN IF NOT EXISTS escalation_first_sent_at TIMESTAMPTZ;

-- Partial index: the escalation cron scans for NON-paused overdue POs, so index
-- the paused ones for fast exclusion / admin review.
CREATE INDEX IF NOT EXISTS idx_po_escalation_paused
  ON public.po_orders(escalation_paused)
  WHERE escalation_paused = true;

-- Column documentation
COMMENT ON COLUMN public.po_orders.escalation_paused IS
  'When true, the daily escalation email cron SKIPS this PO entirely (no emails at any stage). Distinct from alert_grace_period (which still emails).';
COMMENT ON COLUMN public.po_orders.escalation_paused_reason IS
  'Required free-text reason captured when an admin pauses escalation for this PO.';
COMMENT ON COLUMN public.po_orders.escalation_paused_at IS
  'Timestamp the PO was last placed into escalation-paused state (NULL when not paused).';
COMMENT ON COLUMN public.po_orders.escalation_paused_by IS
  'Email (or id) of the admin who paused escalation for this PO.';
COMMENT ON COLUMN public.po_orders.escalation_first_sent_at IS
  'Timestamp of the FIRST escalation email sent for this PO. Drives the stage counter (stage = f(NOW() - escalation_first_sent_at)). NULL until the first email goes out, so a fresh launch starts every PO at Stage 1.';

GRANT ALL PRIVILEGES ON public.po_orders TO service_role, authenticated;

-- ═══════════════════════════════════════════════════════════════════════════
-- Validation — all 5 columns should report YES
-- ═══════════════════════════════════════════════════════════════════════════
SELECT col AS column_name,
       CASE WHEN EXISTS (
         SELECT 1 FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'po_orders'
           AND column_name = col
       ) THEN 'YES' ELSE 'NO' END AS present
FROM (VALUES
  ('escalation_paused'),
  ('escalation_paused_reason'),
  ('escalation_paused_at'),
  ('escalation_paused_by'),
  ('escalation_first_sent_at')
) AS t(col)
ORDER BY col;
