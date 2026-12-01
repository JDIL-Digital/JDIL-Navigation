-- =====================================================================
-- v40: One-time GRN backfill for already-existing BC POs (smart / remark-preserving)
-- =====================================================================
-- CONTEXT
--   BC sync extracts GRN data (grn_number + gran_date) into bc_po_staging
--   correctly, but the promote step historically wrote GRN only when it
--   INSERTED a brand-new PO. POs that already existed in po_orders (first
--   synced as "PO Released") never had their GRN/delivered date/status
--   back-filled when BC later marked them received — ~253 POs were stranded
--   as "PO Released" with a blank GRAN date even though the GRN sits in
--   staging.
--
--   The code fix (server/utils/bcSyncService.js, promote CASE B) back-fills
--   these on the NEXT sync. This script fixes the already-stranded rows NOW,
--   WITHOUT waiting for a re-sync, straight from current staging data.
--
-- SMART / REMARK-PRESERVING BEHAVIOUR (matches the code)
--   * No existing GRN on the PO (null)       → just write the BC GRN. No remark.
--   * PO already had a DIFFERENT GRN/date     → overwrite with BC (BC wins) AND
--                                               APPEND an audit note to
--                                               other_remarks preserving the old
--                                               value. Existing remarks are kept
--                                               (append with " | ", never deleted).
--   * PO already has the SAME GRN/date        → not touched (IS DISTINCT FROM).
--
-- SAFETY
--   * Only touches po_orders rows with bc_source = true  → the 235 original
--     manual POs are NEVER affected.
--   * "BC wins": writes the LATEST staged GRN per PO (max gran_date).
--   * Appends to other_remarks (the free-text field). It does NOT write the
--     `remarks` column, which the UI renders as a fixed dropdown.
--   * Direct SQL — does NOT go through the API route, so NO status-change
--     emails fire (emails are route-only; see server/routes/po.js).
--   * No schema change. All columns already exist.
--
-- HOW TO RUN (Supabase SQL Editor)
--   1. Run STEP 0 (preview) first — read-only, shows what will change.
--   2. If the counts look right, run STEP 1 + STEP 2 (wrapped in a transaction).
--   3. Run STEP 3 (verification) to confirm.
-- =====================================================================


-- =====================================================================
-- STEP 0 — PREVIEW (read-only). What will change, split by case.
-- =====================================================================
WITH latest_grn AS (
  SELECT DISTINCT ON (po_number) po_number, grn_number, gran_date
  FROM bc_po_staging
  WHERE grn_number IS NOT NULL AND btrim(grn_number) <> ''
    AND gran_date  IS NOT NULL AND btrim(gran_date)  <> ''
  ORDER BY po_number, gran_date DESC
)
SELECT
  CASE
    WHEN ((p.grn_number IS NOT NULL AND btrim(p.grn_number) <> '') OR p.delivered_to_rig_date IS NOT NULL)
         AND (p.grn_number IS DISTINCT FROM g.grn_number OR p.delivered_to_rig_date IS DISTINCT FROM g.gran_date::date)
      THEN 'overwrite existing GRN (remark added)'
    WHEN (p.grn_number IS NULL OR btrim(p.grn_number) = '') AND p.delivered_to_rig_date IS NULL
      THEN 'set fresh GRN (no remark)'
    ELSE 'status-only correction (no GRN change)'
  END AS change_type,
  count(*) AS rows
FROM po_orders p
JOIN latest_grn g ON g.po_number = p.po_number
WHERE p.bc_source = true
  AND (
        p.grn_number            IS DISTINCT FROM g.grn_number
     OR p.delivered_to_rig_date IS DISTINCT FROM g.gran_date::date
     OR p.status                IS DISTINCT FROM 'Delivered to Rig'
  )
GROUP BY 1
ORDER BY 1;

WITH latest_qty AS (
  SELECT po_number, item_code, MAX(qty_received) AS qty_received
  FROM bc_po_line_items_staging
  WHERE qty_received > 0
  GROUP BY po_number, item_code
)
SELECT 'po_line_items rows that WILL be raised (qty_received)' AS what, count(*) AS rows
FROM po_line_items pli
JOIN po_orders p   ON p.id = pli.po_id AND p.bc_source = true
JOIN latest_qty q  ON q.po_number = p.po_number AND q.item_code = pli.item_name
WHERE q.qty_received > pli.quantity_delivered;


-- =====================================================================
-- STEP 1 + STEP 2 — the backfill (atomic).
-- =====================================================================
BEGIN;

-- STEP 1 — GRN header backfill (grn_number, delivered_to_rig_date, status),
-- appending a preservation remark to other_remarks ONLY when a different GRN/date
-- already existed. Fresh (previously-empty) GRNs get no remark.
WITH latest_grn AS (
  SELECT DISTINCT ON (po_number) po_number, grn_number, gran_date
  FROM bc_po_staging
  WHERE grn_number IS NOT NULL AND btrim(grn_number) <> ''
    AND gran_date  IS NOT NULL AND btrim(gran_date)  <> ''
  ORDER BY po_number, gran_date DESC
)
UPDATE po_orders p
SET grn_number            = g.grn_number,
    delivered_to_rig_date = g.gran_date::date,
    status                = 'Delivered to Rig',
    other_remarks         = CASE
      WHEN ((p.grn_number IS NOT NULL AND btrim(p.grn_number) <> '') OR p.delivered_to_rig_date IS NOT NULL)
           AND (p.grn_number IS DISTINCT FROM g.grn_number OR p.delivered_to_rig_date IS DISTINCT FROM g.gran_date::date)
      THEN
        CASE WHEN p.other_remarks IS NULL OR btrim(p.other_remarks) = '' THEN '' ELSE p.other_remarks || ' | ' END
        || 'GRN updated from BC on ' || to_char(current_date, 'YYYY-MM-DD')
        || '. Previous GRN entered by rig: ' || COALESCE(NULLIF(btrim(p.grn_number), ''), 'none')
        || ', Previous Date: ' || COALESCE(p.delivered_to_rig_date::text, 'none')
      ELSE p.other_remarks   -- previously empty GRN, or status-only change → leave remarks untouched
    END,
    updated_at            = now()
FROM latest_grn g
WHERE p.po_number = g.po_number
  AND p.bc_source = true
  AND (
        p.grn_number            IS DISTINCT FROM g.grn_number
     OR p.delivered_to_rig_date IS DISTINCT FROM g.gran_date::date
     OR p.status                IS DISTINCT FROM 'Delivered to Rig'
  );

-- STEP 2 — received-qty backfill (raise quantity_delivered up to BC qty_received).
-- Never lowers a value; BC-sourced POs only. Remove this statement if you want
-- the rig team to confirm received quantities manually instead.
WITH latest_qty AS (
  SELECT po_number, item_code, MAX(qty_received) AS qty_received
  FROM bc_po_line_items_staging
  WHERE qty_received > 0
  GROUP BY po_number, item_code
)
UPDATE po_line_items pli
SET quantity_delivered = q.qty_received,
    updated_at         = now()
FROM latest_qty q
JOIN po_orders p ON p.po_number = q.po_number AND p.bc_source = true
WHERE pli.po_id   = p.id
  AND pli.item_name = q.item_code
  AND q.qty_received > pli.quantity_delivered;

COMMIT;


-- =====================================================================
-- STEP 3 — VERIFICATION (read-only). Expect "delivered w/o GRN date" → 0.
-- =====================================================================
SELECT 'bc_source POs delivered WITHOUT a GRN date (expect 0 after backfill)' AS what,
       count(*) AS rows
FROM po_orders
WHERE bc_source = true AND status = 'Delivered to Rig' AND delivered_to_rig_date IS NULL;

SELECT 'bc_source POs now Delivered to Rig WITH a GRN date' AS what,
       count(*) AS rows
FROM po_orders
WHERE bc_source = true AND status = 'Delivered to Rig' AND delivered_to_rig_date IS NOT NULL;

SELECT 'POs that got a preservation remark from this backfill' AS what,
       count(*) AS rows
FROM po_orders
WHERE bc_source = true AND other_remarks LIKE '%GRN updated from BC on%';

-- Spot-check the originally-cited blanket order:
SELECT po_number, status, grn_number, delivered_to_rig_date, other_remarks
FROM po_orders
WHERE mr_number = 'RIG/BO/2627/00095'
ORDER BY po_number;
