-- =====================================================
-- v39: bc_po_staging — add material_description_1 column
-- Lets a BC sync carry Desc1 through staging into
-- po_orders.material_description_1 on promote.
--
-- Adds ONE nullable TEXT column (staging stores all descriptions as TEXT).
-- Touches no existing data; existing rows get NULL.
--
-- Run once in the Supabase SQL Editor BEFORE deploying the server change, so
-- new sync-to-staging rows can carry the value through to promote.
-- =====================================================

ALTER TABLE bc_po_staging
  ADD COLUMN IF NOT EXISTS material_description_1 TEXT;

-- =====================================================
-- Verification
-- =====================================================
SELECT 'material_description_1 on bc_po_staging:' AS info,
  CASE WHEN EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'bc_po_staging' AND column_name = 'material_description_1'
  ) THEN 'YES' ELSE 'NO' END AS status;
