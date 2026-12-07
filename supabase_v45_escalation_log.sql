-- ═══════════════════════════════════════════════════════════════════════════
-- supabase_v45_escalation_log.sql
-- 4-stage escalation email system — per-email audit log.
--
-- One row per escalation email the daily cron attempts: which PO, which stage,
-- the exact TO/CC recipients, the day counter, and the delivery outcome. Backs
-- "when was this PO last escalated?" and daily-volume reporting.
--
-- Creates a NEW table only — touches no existing tables or data. Safe to re-run
-- (CREATE TABLE/INDEX IF NOT EXISTS, DROP POLICY IF EXISTS before CREATE).
-- Run once in the Supabase SQL Editor.
-- (Filed as v45: v40/v41/v42 were already taken by earlier migrations.)
-- ═══════════════════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS public.po_escalation_log (
  id                     BIGSERIAL PRIMARY KEY,
  po_order_id            UUID NOT NULL REFERENCES public.po_orders(id) ON DELETE CASCADE,
  escalation_stage       SMALLINT NOT NULL CHECK (escalation_stage BETWEEN 1 AND 4),
  sent_at                TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_to                TEXT[] NOT NULL,        -- array of TO addresses
  sent_cc                TEXT[],                 -- array of CC addresses
  buyer_code             TEXT,
  rig_name               TEXT,
  days_since_first_email SMALLINT,
  email_subject          TEXT,
  delivery_status        TEXT CHECK (delivery_status IN ('sent','failed','skipped')),
  error_message          TEXT,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.po_escalation_log IS
  'Audit log of every escalation email attempted by the daily escalation cron (one row per PO per stage per send). Used for "last escalated" lookups and daily-volume reporting.';

-- ── Indexes ──────────────────────────────────────────────────────────────────
-- "When was the last email sent for this PO?"
CREATE INDEX IF NOT EXISTS idx_po_escalation_log_po
  ON public.po_escalation_log(po_order_id, sent_at DESC);
-- Daily volume / reporting scans.
CREATE INDEX IF NOT EXISTS idx_po_escalation_log_sent_at
  ON public.po_escalation_log(sent_at DESC);

-- ── Row-Level Security ───────────────────────────────────────────────────────
-- Pattern mirrors supabase_schema.sql ("Admins can read all …") + v8 hardening:
-- RLS ON, admins may SELECT. The server writes with the service_role key, which
-- BYPASSES RLS entirely, so inserts need no policy; the GRANT below is explicit
-- for clarity. No authenticated-role INSERT/UPDATE/DELETE is granted.
ALTER TABLE public.po_escalation_log ENABLE ROW LEVEL SECURITY;

GRANT ALL PRIVILEGES ON public.po_escalation_log TO service_role;
GRANT USAGE, SELECT ON SEQUENCE public.po_escalation_log_id_seq TO service_role;
GRANT SELECT ON public.po_escalation_log TO authenticated;

DROP POLICY IF EXISTS "Admins can read escalation log" ON public.po_escalation_log;
CREATE POLICY "Admins can read escalation log" ON public.po_escalation_log
  FOR SELECT USING (
    EXISTS (SELECT 1 FROM public.users WHERE id = auth.uid() AND role = 'admin')
  );

-- ═══════════════════════════════════════════════════════════════════════════
-- Validation — table exists + structure + RLS policy
-- (AS "check" is double-quoted because CHECK is a reserved word in Postgres.)
-- ═══════════════════════════════════════════════════════════════════════════

-- 1. Table exists?
SELECT 'po_escalation_log table exists:' AS "check",
       CASE WHEN EXISTS (SELECT 1 FROM information_schema.tables
                         WHERE table_schema = 'public' AND table_name = 'po_escalation_log')
            THEN 'YES' ELSE 'NO' END AS status;

-- 2. Column structure
SELECT column_name, data_type, is_nullable
FROM information_schema.columns
WHERE table_schema = 'public' AND table_name = 'po_escalation_log'
ORDER BY ordinal_position;

-- 3. RLS policy exists?
SELECT 'RLS policy exists:' AS "check",
       CASE WHEN EXISTS (SELECT 1 FROM pg_policies
                         WHERE schemaname = 'public'
                           AND tablename = 'po_escalation_log'
                           AND policyname = 'Admins can read escalation log')
            THEN 'YES' ELSE 'NO' END AS status;
