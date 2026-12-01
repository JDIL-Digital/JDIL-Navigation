-- =====================================================
-- v38: po_orders — add material_description_1 column
-- Backs the new "Material Description 1" UI field: READ-ONLY, synced from BC Desc1.
--
-- Final material-description design:
--   "Material Description 1" (UI) = material_description_1  ← BC Desc1  (read-only)
--   "Material Description 2" (UI) = material_description_2  ← BC Desc2  (read-only
--                                   on BC POs, editable on manual POs)
-- The legacy material_description column is left in place (its existing values are
-- kept) but is no longer written by BC sync.
--
-- Adds ONE nullable TEXT column. Touches no existing data; existing rows get NULL.
-- Run once in the Supabase SQL Editor BEFORE deploying the server change.
-- =====================================================

ALTER TABLE po_orders
  ADD COLUMN IF NOT EXISTS material_description_1 TEXT;

-- =====================================================
-- Verification
-- =====================================================
SELECT 'material_description_1 on po_orders:' AS info,
  CASE WHEN EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'po_orders' AND column_name = 'material_description_1'
  ) THEN 'YES' ELSE 'NO' END AS status;
