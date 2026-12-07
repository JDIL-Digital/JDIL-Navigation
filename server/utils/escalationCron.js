/**
 * escalationCron.js — scheduler for the new 4-stage escalation email system.
 *
 * Separate from bcCronScheduler.js (that handles BC sync). Runs
 * sendEscalationEmails() once daily at 09:00 IST.
 *
 * Gated by ESCALATION_ENABLED: unless it is exactly 'true', nothing is
 * scheduled (so the system stays dark until an operator turns it on). The
 * single-flight guard inside escalationService prevents overlapping runs.
 */

const cron = require('node-cron')
const { sendEscalationEmails } = require('./escalationService')

let _scheduled = false
const _tasks = []

function start() {
  if (process.env.ESCALATION_ENABLED !== 'true') {
    console.log('[escalation-cron] DISABLED — 9am IST daily (set ESCALATION_ENABLED=true to enable)')
    return
  }
  if (_scheduled) return

  const run = slot => () => {
    console.log(`[escalation-cron] ${slot} IST trigger fired`)
    sendEscalationEmails().catch(e => console.error('[escalation-cron] run error:', e.message))
  }

  _tasks.push(cron.schedule('0 9 * * *', run('09:00'), { timezone: 'Asia/Kolkata' }))
  _scheduled = true
  console.log('[escalation-cron] scheduler initialized (9am IST daily)')
}

module.exports = { start }
