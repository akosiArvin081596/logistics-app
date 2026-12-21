// C.H. Robinson invoices at the original rate (lib/chr-invoice-original-rate.js on the server):
// the switch's panel on Data issues and the line the invoice review shows. Pure, so
// scripts/test-chr-invoice-original-rate.js reads it as the browser does.

export const SETTINGS_URL = '/api/admin/invoice-chr-original-rate/settings'
// The server announces a change on its own event (NOTIFY_DOMAIN there).
export const CHANGED_EVENT = 'invoice-settings:changed'
export const TITLE = 'C.H. Robinson invoices at the original rate'
export const BLURB = "When a revised C.H. Robinson rate con is lower than Job Tracking's Payment only by its DVIR lines, "
  + 'the Draft Invoice review bills Payment, since C.H. Robinson pays the full amount. A drop the DVIR lines '
  + "don't confirm waits for you to type the total. Automatic invoices and Payment itself are not changed."
export const NEVER_CHANGED = 'Never changed (off)'

// The answer as the panel keeps it: the switch and who changed it last, nothing else.
export function readSettings(answer) {
  const text = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null)
  return {
    enabled: Boolean(answer && answer.enabled === true),
    updatedAt: text(answer && answer.updatedAt),
    updatedBy: text(answer && answer.updatedBy),
  }
}

// "Last changed by <account> on <date and time>", or "Never changed (off)" before anyone has.
export function lastChangedText(answer, { label = (v) => v, when = (v) => v } = {}) {
  const s = readSettings(answer)
  if (!s.updatedAt && !s.updatedBy) return s.enabled ? 'Last change not recorded' : NEVER_CHANGED
  return `Last changed${s.updatedBy ? ` by ${label(s.updatedBy)}` : ''}${s.updatedAt ? ` on ${when(s.updatedAt)}` : ''}`
}

// The review's one line for a draft preview's chrOriginalRate echo, or '' when there is none.
// The figures are the server's, already formatted; nothing is computed here.
export function originalRateLine(echo) {
  const e = echo && typeof echo === 'object' ? echo : null
  const money = (v) => (typeof v === 'string' && /^\$[\d,]+\.\d{2}$/.test(v) ? v : '')
  if (!e || !money(e.originalTotal) || !money(e.rateconTotal)) return ''
  if (e.verdict === 'kept' && money(e.dvirTotal)) {
    return `Billed at the original rate ${e.originalTotal}; the revised rate con shows ${e.rateconTotal} after ${e.dvirTotal} of DVIR lines.`
  }
  if (e.verdict === 'held') {
    return `The original rate is ${e.originalTotal}; the revised rate con shows ${e.rateconTotal}, and its DVIR lines don't confirm the difference. Type the total to bill.`
  }
  return ''
}
