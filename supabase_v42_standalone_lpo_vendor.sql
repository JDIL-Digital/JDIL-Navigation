-- =====================================================================
-- v42: Standalone LPO fetch + vendor master linking (Phase 5, Parts 4-5)
-- =====================================================================
-- (This is the migration the Phase 5 plan referred to as
--  "supabase_v41_standalone_lpo_vendor.sql" — renumbered to v42 because v41 is
--  the RIG prefix backfill.)
--
-- CONTEXT
--   Phase 5 adds a second BC fetch pass that captures standalone LPOs (orders
--   that never came through the blanket-order walk) from the `purchaseorders`
--   master, and auto-links each PO's vendor to the `vendors` master table.
--
-- ALREADY PRESENT (verified against live schema — NOT re-added here):
--   • po_orders.vendor_code       (exists)
--   • bc_po_staging.vendor_code   (exists)
--   `vendors` has: id, name, phone, contact_person, is_active, created_at,
--   updated_at — no code column, so POs link to vendors BY NAME.
--
-- RUN THIS BEFORE deploying the Phase 5 server code (the promote step writes
-- po_orders.vendor_id / bc_fetch_source, and the LPO staging step writes
-- bc_po_staging.bc_fetch_source / vendor_contact_person / vendor_phone).
-- All statements are IF NOT EXISTS / idempotent.
-- =====================================================================

-- ── po_orders ────────────────────────────────────────────────────────
-- Which BC path captured the PO: 'blanket_order' | 'standalone_lpo' | NULL (pre-existing).
ALTER TABLE po_orders  ADD COLUMN IF NOT EXISTS bc_fetch_source TEXT DEFAULT NULL;

-- Link to the vendor master (name-matched; created on first sight, never updated).
ALTER TABLE po_orders  ADD COLUMN IF NOT EXISTS vendor_id UUID REFERENCES vendors(id);

-- ── bc_po_staging ────────────────────────────────────────────────────
ALTER TABLE bc_po_staging ADD COLUMN IF NOT EXISTS bc_fetch_source       TEXT DEFAULT NULL;
ALTER TABLE bc_po_staging ADD COLUMN IF NOT EXISTS vendor_contact_person TEXT DEFAULT NULL;  -- standalone LPO only (from purchaseorders)
ALTER TABLE bc_po_staging ADD COLUMN IF NOT EXISTS vendor_phone          TEXT DEFAULT NULL;  -- standalone LPO only (from purchaseorders)

-- ── Indexes (optional, cheap) ────────────────────────────────────────
CREATE INDEX IF NOT EXISTS idx_po_orders_bc_fetch_source ON po_orders(bc_fetch_source);
CREATE INDEX IF NOT EXISTS idx_po_orders_vendor_id       ON po_orders(vendor_id);

-- ── Verification ─────────────────────────────────────────────────────
SELECT column_name, data_type
FROM information_schema.columns
WHERE table_name = 'po_orders' AND column_name IN ('bc_fetch_source','vendor_id','vendor_code')
ORDER BY column_name;

SELECT column_name, data_type
FROM information_schema.columns
WHERE table_name = 'bc_po_staging' AND column_name IN ('bc_fetch_source','vendor_contact_person','vendor_phone','vendor_code')
ORDER BY column_name;
