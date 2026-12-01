-- =====================================================
-- v37: add bc_po_status column (po_orders + bc_po_staging)
-- Stores the RAW Business Central PO status (e.g. "Pending Approval") for
-- read-only display, separate from po_orders.status (the mapped JDIL workflow
-- status). BC XML-encodes spaces as "_x0020_"; the server decodes them before
-- writing (see bcTransform.decodeBcStatus).
--
-- Adds ONE nullable TEXT column to each table. Touches no existing data;
-- existing rows get NULL. Run once in the Supabase SQL Editor BEFORE deploying
-- the server change (bc_po_staging column is needed by sync-to-staging; po_orders
-- column is needed by promote and by the new read-only "PO Status" field).
-- =====================================================

ALTER TABLE po_orders
  ADD COLUMN IF NOT EXISTS bc_po_status TEXT;

ALTER TABLE bc_po_staging
  ADD COLUMN IF NOT EXISTS bc_po_status TEXT;

-- =====================================================
-- Verification
-- =====================================================
SELECT 'bc_po_status on po_orders:' AS info,
  CASE WHEN EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'po_orders' AND column_name = 'bc_po_status'
  ) THEN 'YES' ELSE 'NO' END AS status
UNION ALL
SELECT 'bc_po_status on bc_po_staging:' AS info,
  CASE WHEN EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'bc_po_staging' AND column_name = 'bc_po_status'
  ) THEN 'YES' ELSE 'NO' END AS status;
