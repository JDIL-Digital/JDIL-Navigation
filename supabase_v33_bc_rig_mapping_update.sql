-- =====================================================
-- v33: bc_rig_mapping — add missing rig prefixes
-- Adds 3 NEW prefixes; leaves every existing row untouched.
--   RJSPDD → Jindal Supreme Dry Dock   (alt spelling; RJSUPDD is kept as-is)
--   RJP    → Jindal Pioneer            (new rig)
--   RJPDD  → Jindal Pioneer Dry Dock   (new rig)
--
-- Columns match the live schema (v19): bc_prefix PK, jdil_rig_name,
-- prefix_length is GENERATED (length(bc_prefix)) so it is NOT inserted here.
-- ON CONFLICT (bc_prefix) DO NOTHING → no duplicates, no overwrite of existing
-- mappings (RJSUPDD, RGEN, etc. are left exactly as they are).
--
-- Longest-match-wins is unaffected: prefixes are matched on the FULL first
-- segment of the BC documentNo (e.g. "RJSPDD/BO/..." → "RJSPDD"), looked up by
-- exact bc_prefix — RJSPDD and RJS never compete.
--
-- Run once in the Supabase SQL Editor.
-- =====================================================

INSERT INTO public.bc_rig_mapping (bc_prefix, jdil_rig_name, active, notes) VALUES
  ('RJSPDD', 'Jindal Supreme Dry Dock', true, 'Alt BC spelling of Jindal Supreme Dry Dock (RJSUPDD kept separately)'),
  ('RJP',    'Jindal Pioneer',          true, 'Jindal Pioneer rig'),
  ('RJPDD',  'Jindal Pioneer Dry Dock', true, 'Jindal Pioneer dry dock')
ON CONFLICT (bc_prefix) DO NOTHING;

-- =====================================================
-- Verification
-- =====================================================
-- The 3 new rows should now be present and active:
SELECT bc_prefix, jdil_rig_name, prefix_length, active
FROM public.bc_rig_mapping
WHERE bc_prefix IN ('RJSPDD', 'RJP', 'RJPDD')
ORDER BY bc_prefix;

-- Full active list, longest prefix first (sanity on match ordering):
SELECT bc_prefix, jdil_rig_name, prefix_length, active
FROM public.bc_rig_mapping
WHERE active = true
ORDER BY prefix_length DESC, bc_prefix;

-- Count check (was 15 after v29 RGEN; expected 18 after this migration):
SELECT COUNT(*) AS total_active_mappings
FROM public.bc_rig_mapping
WHERE active = true;
-- Expected: 18
