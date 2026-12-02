-- =====================================================================
-- v41: RIG prefix backfill (Phase 5, Part 1)
-- =====================================================================
-- CONTEXT
--   extractRigPrefix() used to return "RIG/<2nd-segment>" for documentNos
--   starting with "RIG". The 2nd segment is the document TYPE ("BO"), not a rig,
--   so every RIG/* document resolved to the unmapped prefix "RIG/BO" and those
--   POs were left with rig_name NULL. The code fix (bcTransform.js / the admin
--   route's rigPrefix) now returns the first segment ("RIG"), which maps to
--   Taloja via bc_rig_mapping. New syncs resolve correctly; this script fixes the
--   rows already stranded with a blank rig_name.
--
-- SAFETY
--   • Only touches rows whose po_number starts with "RIG/" AND whose rig_name is
--     currently blank. po_orders is further guarded by bc_source = true so the
--     235 original manual POs are never affected.
--   • Idempotent — re-running changes nothing once rig_name is set.
--   • Run STEP 0 (preview) first; then STEP 1 + STEP 2.
-- =====================================================================

-- STEP 0 — PREVIEW (read-only): how many rows WILL change.
SELECT 'po_orders RIG/* rows missing rig_name (bc_source)' AS what, count(*) AS rows
FROM po_orders
WHERE po_number LIKE 'RIG/%' AND (rig_name IS NULL OR btrim(rig_name) = '') AND bc_source = true;

SELECT 'bc_po_staging RIG/* rows missing rig_name' AS what, count(*) AS rows
FROM bc_po_staging
WHERE po_number LIKE 'RIG/%' AND (rig_name IS NULL OR btrim(rig_name) = '');

-- STEP 1 — Backfill po_orders (bc_source only).
UPDATE po_orders
SET rig_name = 'Taloja'
WHERE po_number LIKE 'RIG/%'
  AND (rig_name IS NULL OR btrim(rig_name) = '')
  AND bc_source = true;

-- STEP 2 — Backfill bc_po_staging.
UPDATE bc_po_staging
SET rig_name = 'Taloja'
WHERE po_number LIKE 'RIG/%'
  AND (rig_name IS NULL OR btrim(rig_name) = '');

-- STEP 3 — VERIFICATION (expect 0 remaining).
SELECT 'po_orders RIG/* still missing rig_name (expect 0)' AS what, count(*) AS rows
FROM po_orders
WHERE po_number LIKE 'RIG/%' AND (rig_name IS NULL OR btrim(rig_name) = '') AND bc_source = true;
