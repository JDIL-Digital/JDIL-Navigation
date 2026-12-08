/**
 * Server-side shared constants for the escalation system.
 * Change recipients / rig managers here (and restart) — nothing about the
 * ladder is editable from the UI by design.
 */

const PINTO   = 'minguel.pinto@jindalmumbai.com'   // vendor-side owner / fallback
const MOORTHY = 'moorthy@jindalmumbai.com'         // logistics-side owner / fallback

// ── New 4-stage escalation recipients (escalationService.js) ─────────────────
const PROCUREMENT_COMMON = 'purchase@jindalmumbai.com'  // buyer-email fallback (unmapped / missing buyer)
const OPS_MANAGER        = 's.chakraborty@jindalmumbai.com' // Shekhar Chakraborty — Stage 4 CC for MAIN rigs
const UMESH_THAKUR       = 'umesh.kishore.thakur@jindalmumbai.com' // Umesh Kishore Thakur — Stage 4 CC for DD + MLU rigs
const MINNU_ANAND        = 'minnu.anand@jindalmumbai.com'   // fallback Rig Manager for unmapped rigs

// ── Login domain restriction + whitelist exceptions ──────────────────────────
// Mirror of client/src/utils/constants.js EMAIL_WHITELIST — keep the two in
// sync. Entries must be lowercase (matched against a normalized email).
const ALLOWED_DOMAIN = 'jindalmumbai.com'
const EMAIL_WHITELIST = [
  'advisor@jindaldrilling.in',
]

/** True if the email is on the allowed domain OR an explicit whitelist entry. */
function isAllowedEmail(email = '') {
  const normalized = String(email).trim().toLowerCase()
  if (normalized.endsWith(`@${ALLOWED_DOMAIN}`)) return true
  if (EMAIL_WHITELIST.includes(normalized)) return true
  return false
}

// Pipeline stages by owning team (used to classify the two escalation flows).
const PURCHASE_STAGES  = ['MR Created', 'PO Released', 'Buyer Assigned', 'Vendor Confirmed']
const LOGISTICS_STAGES = ['At JDIL Location', 'Dispatched from JDIL', 'In Transit to JDIL', 'In Transit to Rig']

// Rig → rig-manager email. "DD" variants share the base rig's manager.
// Directional Drilling and MLU are intentionally excluded — getRigManager()
// returns null for them, which means "skip the Rig Manager CC".
// NOTE (Dec 2026): Pioneer and Discovery 1 managers were SWAPPED for the new
// 4-stage escalation spec; Explorer confirmed sk.sinha. The " DD" variants are
// kept in sync with their base rig so a direct lookup never returns a stale
// email — though getRigManagerEmail() normalizes the name first and matches the
// base entry regardless.
const RIG_MANAGERS = {
  'Discovery 1':       'varun.aggarwal@jindalmumbai.com',   // was sanjay.mahavar (swapped)
  'Discovery 1 DD':    'varun.aggarwal@jindalmumbai.com',
  'Virtue 1':          's.mancharkar@jindalmumbai.com',
  'Virtue 1 DD':       's.mancharkar@jindalmumbai.com',
  'Jindal Star':       'vivek.verma@jindalmumbai.com',
  'Jindal Star DD':    'vivek.verma@jindalmumbai.com',
  'Jindal Explorer':   'sk.sinha@jindalmumbai.com',
  'Jindal Explorer DD':'sk.sinha@jindalmumbai.com',
  'Jindal Pioneer':    'sanjay.mahavar@jindalmumbai.com',   // was varun.aggarwal (swapped)
  'Jindal Pioneer DD': 'sanjay.mahavar@jindalmumbai.com',
  'Jindal Supreme':    'nidhish.kumar@jindalmumbai.com',
  'Jindal Supreme DD': 'nidhish.kumar@jindalmumbai.com',
}

/** Rig-manager email for a rig, or null if the rig has no mapped manager. */
function getRigManager(rigName) {
  if (!rigName) return null
  return RIG_MANAGERS[rigName] || null
}

/**
 * Normalize a rig name for manager lookup: strip a trailing Dry-Dock / DD marker
 * (with or without parentheses, any case) and collapse whitespace. So
 * "Jindal Pioneer Dry Dock", "Jindal Pioneer (Dry Dock)", "Jindal Pioneer DD"
 * and "Jindal Pioneer (DD)" all normalize to "Jindal Pioneer".
 */
function normalizeRigName(name = '') {
  return String(name)
    .replace(/[\s(]*(dry\s*dock|dd)[\s)]*$/i, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Rig-manager email for the NEW escalation system. Normalizes the rig name
 * (handles Dry-Dock variants), then falls back to Minnu Anand when the rig has
 * no mapped manager — so this ALWAYS returns a deliverable address.
 */
function getRigManagerEmail(jdilRigName) {
  const norm = normalizeRigName(jdilRigName)
  return RIG_MANAGERS[norm] || MINNU_ANAND
}

/**
 * Ops category for a rig, used to route the Stage-4 Ops Manager CC.
 * Case-sensitive match on the jdil_rig_name.
 *   'Directional Drilling' → 'DD'
 *   'Mud Logging Unit'     → 'MLU'
 *   'Nagothane' or any name containing 'GEN' → 'GEN'
 *   everything else (Supreme/Pioneer/Star/Discovery/Explorer/Virtue/Taloja,
 *   Dry-Dock variants, …) → 'MAIN'
 */
function getOpsCategory(jdilRigName) {
  const name = String(jdilRigName || '')
  if (name === 'Directional Drilling') return 'DD'
  if (name === 'Mud Logging Unit') return 'MLU'
  if (name === 'Nagothane') return 'GEN'
  if (name.includes('GEN')) return 'GEN'
  return 'MAIN'
}

/**
 * Stage-4 Ops Manager email for a category, or null when no Ops CC applies.
 *   'MAIN'        → Shekhar Chakraborty (OPS_MANAGER)
 *   'DD' | 'MLU'  → Umesh Kishore Thakur
 *   'GEN'         → null (no Ops CC at Stage 4)
 */
function getOpsManagerForCategory(category) {
  if (category === 'MAIN') return OPS_MANAGER
  if (category === 'DD' || category === 'MLU') return UMESH_THAKUR
  return null   // GEN (or anything unknown) → no Ops CC
}

/**
 * Progressive escalation ladder. Purely descriptive — the actual routing is
 * built in staleChecker.js. Exposed to the admin UI as read-only reference.
 * `minDays` is inclusive; a level applies when daysLate >= minDays and below
 * the next level's minDays.
 */
const ESCALATION_LEVELS = [
  {
    key: 'early', label: 'EARLY', range: 'Day 1–2', minDays: 1,
    vendor:    'TO: Buyer',
    logistics: 'TO: Logistics user',
  },
  {
    key: 'concerning', label: 'CONCERNING', range: 'Day 3–4', minDays: 3,
    vendor:    'TO: Buyer · CC: Pinto',
    logistics: 'TO: Logistics user · CC: Moorthy',
  },
  {
    key: 'serious', label: 'SERIOUS', range: 'Day 5+', minDays: 5,
    vendor:    'TO: Buyer · CC: Pinto (Rig Manager gets a dedicated per-rig email)',
    logistics: 'TO: Logistics user · CC: Moorthy (Rig Manager gets a dedicated per-rig email)',
  },
]

/** Classify a days-late count into an escalation level key. */
function levelForDays(daysLate) {
  if (daysLate >= 5) return 'serious'
  if (daysLate >= 3) return 'concerning'
  return 'early' // 1–2 (callers only pass daysLate >= 1)
}

module.exports = {
  PINTO, MOORTHY,
  PROCUREMENT_COMMON, OPS_MANAGER, UMESH_THAKUR, MINNU_ANAND,
  ALLOWED_DOMAIN, EMAIL_WHITELIST, isAllowedEmail,
  PURCHASE_STAGES, LOGISTICS_STAGES,
  RIG_MANAGERS, getRigManager,
  normalizeRigName, getRigManagerEmail,
  getOpsCategory, getOpsManagerForCategory,
  ESCALATION_LEVELS, levelForDays,
}
