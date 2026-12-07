-- ═══════════════════════════════════════════════════════════════════════════
-- supabase_v44_buyer_email_mapping.sql
-- 4-stage escalation email system — buyer → email resolution.
--
-- Adds an `email` column to bc_buyer_mapping and populates it for 9 buyers.
-- Unmapped codes stay NULL and the escalation router falls back to
-- procurement@jindalmumbai.com + Pinto.
--
-- WHAT THIS MIGRATION DOES:
--   • 8 existing buyer codes get an email via UPDATE … FROM VALUES
--     (AC-36, AD-44, DC-22, MC-38, PM-29, RT-13, UN-45, Sahil Kini).
--   • The 'Anthony Ranjire' row is UPDATED in place — spelling fix to
--     'Anthany Ranjire', jdil_buyer_code changed from 'Anthony Ranjire' to the
--     routing code 'AR-46', and the email added. Same person; the 'o' spelling
--     was a typo. NO new row is inserted.
--   • AP-31 is intentionally left unmapped — FORMER employee who left the
--     company; its POs route to procurement@jindalmumbai.com + Pinto fallback.
--   • No rows are INSERTed. Every statement is an idempotent UPDATE.
--   • Fully safe to re-run (see idempotency notes on each block).
--
-- SCHEMA NOTES (verified against the live table before writing this file):
--   • bc_buyer_mapping PRIMARY KEY is bc_buyer_code (NOT jdil_buyer_code).
--   • jdil_buyer_code has NO unique constraint → cannot ON CONFLICT on it.
--   • po_orders.buyer_code stores the jdil_buyer_code value, so email routing
--     keys on jdil_buyer_code. All rows are therefore matched by
--     jdil_buyer_code via UPDATE (no INSERT / ON CONFLICT needed).
--   • The Anthony→Anthany row keeps its existing bc_buyer_code PK
--     ('ANTHONY.RANJIRE'); only jdil_buyer_code/full_name/email/active change.
--     Routing is on jdil_buyer_code, so the BC-side PK value is irrelevant.
--
-- Run once in the Supabase SQL Editor.
-- (Filed as v44: v40/v41/v42 were already taken by earlier migrations.)
-- ═══════════════════════════════════════════════════════════════════════════

-- ── 1. Add the email column ──────────────────────────────────────────────────
ALTER TABLE public.bc_buyer_mapping
  ADD COLUMN IF NOT EXISTS email TEXT;

COMMENT ON COLUMN public.bc_buyer_mapping.email IS
  'Email of this buyer for escalation routing. NULL means fall back to procurement@jindalmumbai.com + Pinto.';

-- ── 2. Set email on the 8 existing buyer rows (keyed on jdil_buyer_code) ──────
--    UPDATE is idempotent; rows are matched by the routing key po_orders uses.
UPDATE public.bc_buyer_mapping AS m
SET email = v.email, updated_at = now()
FROM (VALUES
  ('AC-36',      'anil.chavan@jindalmumbai.com'),
  ('AD-44',      'archana.dalvi@jindalmumbai.com'),
  ('DC-22',      'dharmendra.chauhan@jindalmumbai.com'),
  ('MC-38',      'mahesh.chaumal@jindalmumbai.com'),
  ('PM-29',      'pratik.more@jindalmumbai.com'),
  ('RT-13',      'roshan.thakare@jindalmumbai.com'),
  ('UN-45',      'umesh.nikam@jindalmumbai.com'),
  ('Sahil Kini', 'sahil.kini@jindalmumbai.com')
) AS v(jdil_buyer_code, email)
WHERE m.jdil_buyer_code = v.jdil_buyer_code;

-- ── 3. Correct Anthony Ranjire (misspelling) and set his routing code + email ─
--    He is the same person as 'Anthany Ranjire' — fixing spelling + adding
--    routing code AR-46 + email. The OR clause makes the statement a no-op on
--    re-run (after the first run the 'Anthony Ranjire' key is gone and AR-46
--    already has its email), so it is fully idempotent.
UPDATE public.bc_buyer_mapping
SET jdil_buyer_code = 'AR-46',
    full_name = 'Anthany Ranjire',
    email = 'anthany.ranjire@jindalmumbai.com',
    active = true,
    updated_at = now()
WHERE jdil_buyer_code = 'Anthony Ranjire'
   OR (jdil_buyer_code = 'AR-46' AND email IS NULL);  -- idempotent re-run safety

-- ═══════════════════════════════════════════════════════════════════════════
-- Validation — 9 rows should carry an email (the 8 updated + AR-46, which is the
-- renamed Anthony row). Unmapped codes (AP-31 [former employee], MB-42, RV, SN,
-- ACCOUNTS) should remain NULL.
-- ═══════════════════════════════════════════════════════════════════════════
SELECT jdil_buyer_code, full_name, email
FROM public.bc_buyer_mapping
ORDER BY (email IS NULL), jdil_buyer_code;

SELECT COUNT(*) AS rows_with_email
FROM public.bc_buyer_mapping
WHERE email IS NOT NULL;
-- Expected: 9  (AC-36, AD-44, DC-22, MC-38, PM-29, RT-13, UN-45, Sahil Kini, AR-46)
