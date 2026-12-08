-- ═══════════════════════════════════════════════════════════════════════════
-- supabase_v46_cleanup_zero_dates.sql
-- Purpose: Clean up BC empty-date placeholder (0001-01-01) that was stored
--          verbatim in po_date and mr_date.
--
-- Before fix: parseDate() (server/utils/bcTransform.js) accepted 0001-01-01 as a
--             valid date and stored it as-is.
-- After fix:  parseDate() rejects any year < 1900 and returns NULL, so new BC
--             syncs no longer write the placeholder.
--
-- This one-time cleanup NULLs out the EXISTING bad values so they stop polluting
-- escalation (the candidate query matches po_date < today-45d; 0001-01-01 falsely
-- matched ~419 POs) and stop rendering absurd "days overdue" values in the UI.
--
-- Scanned impact at time of writing: 421 POs with po_date = 0001-01-01 (all
-- bc_source = true), 421 with mr_date = 0001-01-01.
--
-- Idempotent: safe to re-run — after the first run no rows satisfy the WHERE
-- clause, so subsequent runs update 0 rows.
--
-- Run once in the Supabase SQL Editor.
-- ═══════════════════════════════════════════════════════════════════════════

UPDATE po_orders
SET po_date = NULL,
    updated_at = NOW()
WHERE po_date < '1900-01-01';

UPDATE po_orders
SET mr_date = NULL,
    updated_at = NOW()
WHERE mr_date < '1900-01-01';

-- ── Validation ───────────────────────────────────────────────────────────────
SELECT 'POs with po_date < 1900 after cleanup:' AS "check", COUNT(*) AS count
FROM po_orders WHERE po_date < '1900-01-01';

SELECT 'POs with mr_date < 1900 after cleanup:' AS "check", COUNT(*) AS count
FROM po_orders WHERE mr_date < '1900-01-01';

SELECT 'Total POs with po_date IS NULL (should include ~421 formerly 0001-01-01):' AS "check", COUNT(*) AS count
FROM po_orders WHERE po_date IS NULL;
